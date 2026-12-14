import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAdapter, type ClaudeQuery, type ClaudeSdk } from "../src/adapters/claude.js";
import {
  DEFAULT_CLAUDE_FALLBACK_COOLDOWN_MS,
  ModelCooldowns,
  claudeModelConfig,
  cooldownUntil,
  isExhaustionText,
  resolveClaudeModels,
} from "../src/adapters/claude-models.js";
import type { AgentEvent, AgentStartOptions } from "../src/adapters/types.js";
import { loadConfig } from "../src/config.js";
import { startApp, waitFor } from "./helpers.js";

describe("claude model config", () => {
  it("defaults to claude-opus-5-5 with claude-fable-5-2 as fallback and a 1h cooldown", () => {
    assert.deepEqual(claudeModelConfig({}), {
      defaultModel: "claude-opus-5-5",
      fallbackModel: "claude-fable-5-2",
      fallbackCooldownMs: DEFAULT_CLAUDE_FALLBACK_COOLDOWN_MS,
    });
    assert.equal(DEFAULT_CLAUDE_FALLBACK_COOLDOWN_MS, 3_600_000);
  });

  it("reads the env, keeps the legacy name, and lets an empty or none fallback turn it off", () => {
    assert.equal(claudeModelConfig({ KENNEL_CLAUDE_MODEL: "claude-sonnet-5-5" }).defaultModel, "claude-sonnet-5-5");
    assert.equal(
      claudeModelConfig({ KENNEL_CLAUDE_MODEL: "claude-sonnet-5-5", KENNEL_CLAUDE_DEFAULT_MODEL: "claude-opus-5-5" }).defaultModel,
      "claude-opus-5-5",
    );
    assert.equal(claudeModelConfig({ KENNEL_CLAUDE_FALLBACK_MODEL: "claude-sonnet-5-5" }).fallbackModel, "claude-sonnet-5-5");
    assert.equal(claudeModelConfig({ KENNEL_CLAUDE_FALLBACK_MODEL: "" }).fallbackModel, null);
    assert.equal(claudeModelConfig({ KENNEL_CLAUDE_FALLBACK_MODEL: "none" }).fallbackModel, null);
    assert.equal(claudeModelConfig({ KENNEL_CLAUDE_FALLBACK_COOLDOWN_MS: "60000" }).fallbackCooldownMs, 60_000);
    assert.throws(() => claudeModelConfig({ KENNEL_CLAUDE_FALLBACK_COOLDOWN_MS: "soon" }), /KENNEL_CLAUDE_FALLBACK_COOLDOWN_MS/);
  });

  it("loadConfig carries the Claude model config", () => {
    const config = loadConfig({ KENNEL_TOKEN: "t", KENNEL_DATA_DIR: "/tmp/kennel-models-test", KENNEL_CLAUDE_FALLBACK_MODEL: "none" });
    assert.equal(config.claudeModels?.defaultModel, "claude-opus-5-5");
    assert.equal(config.claudeModels?.fallbackModel, null);
  });

  it("an explicit session model wins, and the fallback is dropped when it equals the model", () => {
    const config = claudeModelConfig({});
    assert.deepEqual(resolveClaudeModels(null, config), { model: "claude-opus-5-5", fallbackModel: "claude-fable-5-2" });
    assert.deepEqual(resolveClaudeModels("", config), { model: "claude-opus-5-5", fallbackModel: "claude-fable-5-2" });
    assert.deepEqual(resolveClaudeModels("claude-sonnet-5-5", config), { model: "claude-sonnet-5-5", fallbackModel: "claude-fable-5-2" });
    assert.deepEqual(resolveClaudeModels("claude-fable-5-2", config), { model: "claude-fable-5-2", fallbackModel: null });
    assert.deepEqual(resolveClaudeModels("Claude-Fable-5-2", config), { model: "Claude-Fable-5-2", fallbackModel: null });
  });

  it("classifies exhaustion wording and leaves ordinary errors alone", () => {
    for (const text of [
      "You've hit your limit · resets 3pm (UTC)",
      "You've reached your Fable usage limit",
      "Claude AI usage limit reached|1765400000",
      "API Error: 429 {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\"}}",
      "API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}",
      "Request rejected (429): Too Many Requests",
      "Fable 5 requires usage credits",
      "You're out of extra usage",
      "Quota exceeded for this model",
    ]) {
      assert.equal(isExhaustionText(text), true, text);
    }
    for (const text of [
      "Tests failed: 3 of 429 passed",
      "API Error: 400 invalid_request_error: prompt is too long",
      "API Error: 401 authentication_error",
      "Error: ENOENT: no such file or directory",
      "Reached maximum number of turns (50)",
      "API Error: 500 Internal server error",
      undefined,
    ]) {
      assert.equal(isExhaustionText(text), false, String(text));
    }
  });

  it("uses a future reset time, else now plus the cooldown", () => {
    const now = 1_000_000_000_000;
    assert.equal(cooldownUntil(now, 1000), now + 1000);
    assert.equal(cooldownUntil(now, 1000, now / 1000 + 7200), now + 7_200_000);
    assert.equal(cooldownUntil(now, 1000, now / 1000 - 10), now + 1000);
  });

  it("ModelCooldowns expires entries", () => {
    let now = 0;
    const cooldowns = new ModelCooldowns(() => now);
    assert.equal(cooldowns.activeUntil("claude-fable-5-2"), null);
    cooldowns.mark("claude-fable-5-2", 100);
    assert.equal(cooldowns.activeUntil("CLAUDE-FABLE-5-2"), 100);
    now = 100;
    assert.equal(cooldowns.activeUntil("claude-fable-5-2"), null);
  });
});

/** Scripted Claude session: each delivered prompt gets the next scripted turn on the current model. */
class ScriptedQuery implements ClaudeQuery {
  readonly models: string[] = [];
  readonly prompts: string[] = [];
  readonly setModelCalls: string[] = [];
  model: string;
  private pending: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private done = false;

  constructor(
    options: Options | undefined,
    private readonly turn: (model: string, prompt: string, index: number) => unknown[],
  ) {
    this.model = options?.model ?? "";
  }

  push(message: SDKUserMessage | null): void {
    if (message === null) this.done = true;
    else this.pending.push(message);
    this.wake?.();
    this.wake = null;
  }

  interrupt(): Promise<void> {
    return Promise.resolve();
  }

  async return(): Promise<void> {
    this.push(null);
  }

  async setModel(model?: string): Promise<void> {
    this.setModelCalls.push(model ?? "");
    this.model = model ?? "";
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
    yield { type: "system", subtype: "init", session_id: "sess_f" };
    let index = 0;
    while (true) {
      while (this.pending.length === 0 && !this.done) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      }
      const message = this.pending.shift();
      if (!message) return;
      const prompt = String(message.message.content);
      this.prompts.push(prompt);
      this.models.push(this.model);
      for (const item of this.turn(this.model, prompt, index)) yield { session_id: "sess_f", ...(item as object) };
      index += 1;
    }
  }
}

function scriptedSdk(turn: (model: string, prompt: string, index: number) => unknown[], seen: { options?: Options; query?: ScriptedQuery }): ClaudeSdk {
  return {
    query({ prompt, options }) {
      const query = new ScriptedQuery(options, turn);
      seen.options = options;
      seen.query = query;
      void (async () => {
        for await (const message of prompt) query.push(message);
      })();
      return query;
    },
  };
}

const ok = (result = "done") => ({ type: "result", subtype: "success", is_error: false, result, num_turns: 1, usage: { output_tokens: 5 } });
const limitTurn = (resetsAt?: number) => [
  { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", ...(resetsAt ? { resetsAt } : {}) } },
  { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your limit · resets 3pm" }] } },
  { type: "result", subtype: "success", is_error: true, result: "You've hit your limit · resets 3pm", num_turns: 1, usage: { output_tokens: 0 } },
];

async function run(
  turn: (model: string, prompt: string, index: number) => unknown[],
  start: Partial<AgentStartOptions> = {},
  cooldowns = new ModelCooldowns(),
): Promise<{ events: AgentEvent[]; seen: { options?: Options; query?: ScriptedQuery }; deliver: (text: string) => Promise<void>; close: () => Promise<void> }> {
  const seen: { options?: Options; query?: ScriptedQuery } = {};
  const events: AgentEvent[] = [];
  const adapter = new ClaudeAdapter(scriptedSdk(turn, seen), cooldowns);
  const running = await adapter.start({
    cwd: "/tmp/work",
    nativeId: "sess_f",
    permissions: {},
    onEvent: (event) => events.push(event),
    onNativeId: () => undefined,
    ...start,
  });
  return {
    events,
    seen,
    deliver: (text) => running.deliver(text),
    close: () => running.close(),
  };
}

const turns = (events: AgentEvent[]) => events.filter((event) => event.type === "turn_completed");

describe("claude adapter models", () => {
  it("starts on the given model and passes the native fallback only when it differs", async () => {
    const a = await run(() => [ok()], { model: "claude-fable-5-2", fallbackModel: "claude-opus-5-5" });
    assert.equal(a.seen.options?.model, "claude-fable-5-2");
    assert.equal(a.seen.options?.fallbackModel, "claude-opus-5-5");
    assert.equal(a.seen.options?.resume, "sess_f");
    await a.close();
    const b = await run(() => [ok()], { model: "claude-opus-5-5", fallbackModel: "claude-opus-5-5" });
    assert.equal(b.seen.options?.model, "claude-opus-5-5");
    assert.equal(b.seen.options?.fallbackModel, undefined);
    await b.close();
    const c = await run(() => [ok()], { model: "claude-fable-5-2", fallbackModel: null });
    assert.equal(c.seen.options?.fallbackModel, undefined);
    await c.close();
  });

  it("resolves from the runner environment when the control plane sends nothing", async () => {
    const saved = { ...process.env };
    try {
      delete process.env.KENNEL_CLAUDE_MODEL;
      delete process.env.KENNEL_CLAUDE_DEFAULT_MODEL;
      delete process.env.KENNEL_CLAUDE_FALLBACK_MODEL;
      const a = await run(() => [ok()]);
      assert.equal(a.seen.options?.model, "claude-opus-5-5");
      assert.equal(a.seen.options?.fallbackModel, "claude-fable-5-2");
      await a.close();
      const b = await run(() => [ok()], { model: "claude-sonnet-5-5" });
      assert.equal(b.seen.options?.model, "claude-sonnet-5-5");
      assert.equal(b.seen.options?.fallbackModel, "claude-fable-5-2");
      await b.close();
      process.env.KENNEL_CLAUDE_MODEL = "claude-haiku-5-5";
      const c = await run(() => [ok()]);
      assert.equal(c.seen.options?.model, "claude-haiku-5-5");
      await c.close();
    } finally {
      for (const key of ["KENNEL_CLAUDE_MODEL", "KENNEL_CLAUDE_DEFAULT_MODEL", "KENNEL_CLAUDE_FALLBACK_MODEL"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it("retries an exhausted turn once on the fallback in the same session, then stays there until the reset", async () => {
    let now = 1_000_000_000_000;
    const cooldowns = new ModelCooldowns(() => now);
    const resetsAt = now / 1000 + 600;
    const a = await run(
      (model) => (model === "claude-fable-5-2" ? limitTurn(resetsAt) : [ok(`on ${model}`)]),
      { model: "claude-fable-5-2", fallbackModel: "claude-opus-5-5", fallbackCooldownMs: 60_000 },
      cooldowns,
    );
    await a.deliver("fix it");
    await waitFor(async () => turns(a.events).length === 1);
    const query = a.seen.query!;
    assert.deepEqual(query.prompts, ["fix it", "fix it"]);
    assert.deepEqual(query.models, ["claude-fable-5-2", "claude-opus-5-5"]);
    assert.deepEqual(query.setModelCalls, ["claude-opus-5-5"]);
    const [done] = turns(a.events);
    assert.equal(done!.data.status, "completed");
    assert.equal(done!.data.result, "on claude-opus-5-5");
    assert.equal(done!.data.model, "claude-opus-5-5");
    assert.equal(done!.data.modelFallback, true);
    const notice = a.events.find((event) => event.type === "error" && event.data.modelFallback);
    assert.ok(notice);
    assert.equal(notice.data.stream, "kennel");
    assert.equal(notice.data.fatal, undefined);
    const fallback = notice.data.modelFallback as Record<string, unknown>;
    assert.equal(fallback.from, "claude-fable-5-2");
    assert.equal(fallback.to, "claude-opus-5-5");
    assert.equal(fallback.until, new Date(resetsAt * 1000).toISOString());

    // Next prompt during the cooldown stays on the fallback.
    now += 60_000;
    await a.deliver("next");
    await waitFor(async () => turns(a.events).length === 2);
    assert.equal(query.models.at(-1), "claude-opus-5-5");
    assert.equal(turns(a.events)[1]!.data.modelFallback, undefined);

    // After the reset, the main model is tried again.
    now = resetsAt * 1000 + 1;
    await a.deliver("later");
    await waitFor(async () => turns(a.events).length === 3);
    // Fable is exhausted again, so this prompt falls back again (once).
    assert.deepEqual(query.models.slice(-2), ["claude-fable-5-2", "claude-opus-5-5"]);
    assert.deepEqual(query.setModelCalls, ["claude-opus-5-5", "claude-fable-5-2", "claude-opus-5-5"]);
    assert.ok(a.events.some((event) => event.type === "error" && (event.data.modelFallback as { restored?: boolean } | undefined)?.restored));
    await a.close();
  });

  it("uses the cooldown when no reset time is known and shares it with a new session", async () => {
    let now = 5_000_000;
    const cooldowns = new ModelCooldowns(() => now);
    const turn = (model: string) =>
      model === "claude-fable-5-2"
        ? [{ type: "result", subtype: "success", is_error: true, result: "API Error: 529 overloaded_error", num_turns: 1 }]
        : [ok()];
    const a = await run(turn, { model: "claude-fable-5-2", fallbackModel: "claude-opus-5-5", fallbackCooldownMs: 1000 }, cooldowns);
    await a.deliver("one");
    await waitFor(async () => turns(a.events).length === 1);
    const notice = a.events.find((event) => event.type === "error" && event.data.modelFallback)!;
    assert.equal((notice.data.modelFallback as { until: string }).until, new Date(now + 1000).toISOString());
    await a.close();

    const b = await run(turn, { model: "claude-fable-5-2", fallbackModel: "claude-opus-5-5", fallbackCooldownMs: 1000 }, cooldowns);
    assert.equal(b.seen.options?.model, "claude-fable-5-2");
    await b.deliver("two");
    await waitFor(async () => turns(b.events).length === 1);
    assert.deepEqual(b.seen.query!.models, ["claude-opus-5-5"]);
    assert.equal(turns(b.events)[0]!.data.status, "completed");
    await b.close();
  });

  it("does not loop: a failure on the fallback is reported as a failed turn", async () => {
    const a = await run(() => limitTurn(), { model: "claude-fable-5-2", fallbackModel: "claude-opus-5-5" });
    await a.deliver("x");
    await waitFor(async () => turns(a.events).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(a.seen.query!.models, ["claude-fable-5-2", "claude-opus-5-5"]);
    assert.equal(turns(a.events).length, 1);
    assert.equal(turns(a.events)[0]!.data.status, "failed");
    assert.equal(turns(a.events)[0]!.data.model, "claude-opus-5-5");
    await a.close();
  });

  it("does not fall back on ordinary errors, on success, or when fallback is off", async () => {
    const ordinary = await run(
      () => [{ type: "result", subtype: "error_during_execution", is_error: true, errors: ["prompt is too long"], num_turns: 1 }],
      { model: "claude-fable-5-2", fallbackModel: "claude-opus-5-5" },
    );
    await ordinary.deliver("x");
    await waitFor(async () => turns(ordinary.events).length === 1);
    assert.equal(turns(ordinary.events)[0]!.data.status, "failed");
    assert.deepEqual(ordinary.seen.query!.models, ["claude-fable-5-2"]);
    assert.deepEqual(ordinary.seen.query!.setModelCalls, []);
    await ordinary.close();

    // A rate-limit warning event on a turn that succeeds is not a fallback.
    const fine = await run(
      () => [{ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning" } }, ok()],
      { model: "claude-fable-5-2", fallbackModel: "claude-opus-5-5" },
    );
    await fine.deliver("x");
    await waitFor(async () => turns(fine.events).length === 1);
    assert.equal(turns(fine.events)[0]!.data.status, "completed");
    assert.equal(turns(fine.events)[0]!.data.model, "claude-fable-5-2");
    await fine.close();

    const off = await run(() => limitTurn(), { model: "claude-fable-5-2", fallbackModel: null });
    await off.deliver("x");
    await waitFor(async () => turns(off.events).length === 1);
    assert.equal(turns(off.events)[0]!.data.status, "failed");
    assert.deepEqual(off.seen.query!.models, ["claude-fable-5-2"]);
    await off.close();
  });
});

describe("session view models", () => {
  it("shows the effective model and fallback, and sends them to the agent", async () => {
    const seen: Options[] = [];
    const sdk: ClaudeSdk = {
      query({ prompt, options }) {
        if (options) seen.push(options);
        const query = new ScriptedQuery(options, () => [ok()]);
        void (async () => {
          for await (const message of prompt) query.push(message);
        })();
        return query;
      },
    };
    const app = await startApp({ adapters: { claude: new ClaudeAdapter(sdk) } });
    try {
      const plain = await app.api("POST", "/sessions", { repo: app.repo, baseBranch: "main", agent: "claude" });
      assert.equal(plain.body.model, null);
      assert.equal(plain.body.effectiveModel, "claude-opus-5-5");
      assert.equal(plain.body.fallbackModel, "claude-fable-5-2");
      const pinned = await app.api("POST", "/sessions", { repo: app.repo, baseBranch: "main", agent: "claude", model: "claude-fable-5-2" });
      assert.equal(pinned.body.effectiveModel, "claude-fable-5-2");
      assert.equal(pinned.body.fallbackModel, null);
      const echo = await app.api("POST", "/sessions", { repo: app.repo, baseBranch: "main", agent: "echo" });
      assert.equal(echo.body.effectiveModel, null);
      assert.equal(echo.body.fallbackModel, null);
      const listed = await app.api("GET", "/sessions");
      const byId = new Map((listed.body.sessions as Array<{ id: string; effectiveModel: string | null }>).map((s) => [s.id, s]));
      assert.equal(byId.get(plain.body.id)?.effectiveModel, "claude-opus-5-5");

      await app.api("POST", `/sessions/${plain.body.id}/prompts`, { text: "hi", mode: "queue" });
      await waitFor(async () => seen.length === 1);
      assert.equal(seen[0]!.model, "claude-opus-5-5");
      assert.equal(seen[0]!.fallbackModel, "claude-fable-5-2");
    } finally {
      await app.stop();
    }
  });
});
