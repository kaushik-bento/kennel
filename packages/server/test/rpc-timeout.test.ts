import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { decodeFrame, encodeFrame } from "../src/runner/protocol.js";
import { RunnerConnection } from "../src/sandbox/runner-client.js";
import type { RunnerStdio } from "../src/sandbox/types.js";
import { loadConfig } from "../src/config.js";
import { TimeoutError, withTimeout } from "../src/timeout.js";

/** A runner that reads requests and answers only when the test says so. */
function silentRunner(): { io: RunnerStdio; requests: Array<{ id: number; method: string }>; answer(id: number, result: unknown): void } {
  const output = new PassThrough();
  const requests: Array<{ id: number; method: string }> = [];
  const io: RunnerStdio = {
    sandboxId: "sb-silent",
    write: async (frame) => {
      requests.push(decodeFrame(frame.trim()) as unknown as { id: number; method: string });
    },
    async *lines() {
      for await (const line of createInterface({ input: output })) yield line;
    },
    close: async () => {
      output.end();
    },
  };
  return {
    io,
    requests,
    answer(id, result) {
      output.write(encodeFrame({ id, result }));
    },
  };
}

describe("runner rpc timeouts", () => {
  it("rejects a hung rpc with a timeout, drops the pending entry, and ignores the late response", async () => {
    const runner = silentRunner();
    const conn = new RunnerConnection(runner.io, { rpcMs: 30, rpcSlowMs: 80 });
    const started = Date.now();
    await assert.rejects(conn.rpc("deliver", { text: "hi" }), (err: unknown) => {
      assert.ok(err instanceof TimeoutError);
      assert.match((err as Error).message, /runner deliver timed out after 30ms/);
      return true;
    });
    assert.ok(Date.now() - started < 1000);
    assert.equal(conn.pendingCount, 0);

    // The answer arrives after the caller gave up: nothing is waiting for it and nothing throws.
    runner.answer(runner.requests[0]!.id, { late: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(conn.pendingCount, 0);

    // The connection still works for an rpc that is answered in time.
    const next = conn.rpc("steer", { text: "go" });
    await new Promise((resolve) => setImmediate(resolve));
    runner.answer(runner.requests[1]!.id, { ok: 1 });
    assert.deepEqual(await next, { ok: 1 });
    await conn.release();
  });

  it("gives start, bootstrap and finish the slower timeout", async () => {
    const runner = silentRunner();
    const conn = new RunnerConnection(runner.io, { rpcMs: 30, rpcSlowMs: 90 });
    assert.equal(conn.timeoutFor("bootstrap"), 90);
    assert.equal(conn.timeoutFor("finish"), 90);
    assert.equal(conn.timeoutFor("start"), 90);
    assert.equal(conn.timeoutFor("interrupt"), 30);
    const started = Date.now();
    await assert.rejects(conn.rpc("finish", {}), /runner finish timed out after 90ms/);
    assert.ok(Date.now() - started >= 80);
    assert.equal(conn.pendingCount, 0);
    await conn.release();
  });

  it("bounds a write that never completes and a close that never returns", async () => {
    const io: RunnerStdio = {
      sandboxId: "sb-stuck",
      write: () => new Promise<void>(() => undefined),
      async *lines() {
        await new Promise<void>(() => undefined);
      },
      close: () => new Promise<void>(() => undefined),
    };
    const conn = new RunnerConnection(io, { rpcMs: 20, closeMs: 30 });
    await assert.rejects(conn.rpc("interrupt", {}), /timed out after 20ms/);
    assert.equal(conn.pendingCount, 0);
    const started = Date.now();
    await conn.release();
    assert.ok(Date.now() - started < 1000);
    await assert.rejects(conn.rpc("deliver", {}), /runner connection closed/);
  });

  it("withTimeout swallows a late rejection", async () => {
    let fail: (err: Error) => void = () => undefined;
    const work = new Promise<void>((_, reject) => {
      fail = reject;
    });
    await assert.rejects(withTimeout(work, 10, "slow thing"), /slow thing timed out after 10ms/);
    fail(new Error("late"));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it("reads the timeouts from the environment with sane defaults", () => {
    const defaults = loadConfig({ KENNEL_TOKEN: "t" } as NodeJS.ProcessEnv);
    assert.equal(defaults.rpcTimeoutMs, 45_000);
    assert.equal(defaults.rpcSlowTimeoutMs, 120_000);
    assert.equal(defaults.modalTimeoutMs, 60_000);
    assert.equal(defaults.actionTimeoutMs, 60_000);
    const custom = loadConfig({
      KENNEL_TOKEN: "t",
      KENNEL_RPC_TIMEOUT_MS: "30000",
      KENNEL_RPC_SLOW_TIMEOUT_MS: "90000",
      KENNEL_MODAL_TIMEOUT_MS: "40000",
      KENNEL_ACTION_TIMEOUT_MS: "20000",
    } as NodeJS.ProcessEnv);
    assert.deepEqual(
      [custom.rpcTimeoutMs, custom.rpcSlowTimeoutMs, custom.modalTimeoutMs, custom.actionTimeoutMs],
      [30_000, 90_000, 40_000, 20_000],
    );
    assert.throws(() => loadConfig({ KENNEL_TOKEN: "t", KENNEL_RPC_TIMEOUT_MS: "soon" } as NodeJS.ProcessEnv), /invalid KENNEL_RPC_TIMEOUT_MS/);
  });
});
