import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { agentEnv } from "../agent-env.js";
import {
  ModelCooldowns,
  claudeModelConfig,
  cooldownUntil,
  isExhaustionError,
  isExhaustionText,
  resolveClaudeModels,
  sameModel,
} from "./claude-models.js";
import type { AgentAdapter, AgentEvent, AgentStartOptions, RunningAgent } from "./types.js";

export interface ClaudeQuery extends AsyncIterable<unknown> {
  interrupt(): Promise<unknown>;
  return?(value?: unknown): Promise<unknown>;
  close?(): void;
  /** Streaming-input only. Switches the model for the following turns of the same Claude session. */
  setModel?(model?: string): Promise<unknown>;
}

export interface ClaudeSdk {
  query(args: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }): ClaudeQuery;
}

export interface ClaudeMessage {
  type?: string;
  subtype?: string;
  session_id?: string;
  is_error?: boolean;
  result?: string;
  usage?: unknown;
  total_cost_usd?: number;
  modelUsage?: unknown;
  num_turns?: number;
  errors?: string[];
  stop_reason?: string | null;
  terminal_reason?: string;
  /** Set on assistant messages that carry an API error (SDKAssistantMessageError). */
  error?: string;
  /** rate_limit_event payload (claude.ai subscription limits). resetsAt is unix seconds. */
  rate_limit_info?: { status?: string; resetsAt?: number; rateLimitType?: string };
  message?: { content?: unknown };
  event?: {
    type?: string;
    delta?: { type?: string; text?: string };
    content_block?: { type?: string; id?: string; name?: string };
  };
}

function userMessage(text: string, steer: boolean): SDKUserMessage {
  const message: SDKUserMessage = {
    type: "user",
    uuid: randomUUID(),
    message: { role: "user", content: text },
    parent_tool_use_id: null,
  };
  if (steer) {
    message.priority = "now";
    message.origin = { kind: "human" };
  }
  return message;
}

class PromptBridge {
  private queue: Array<SDKUserMessage | null> = [];
  private waiters: Array<(message: SDKUserMessage | null) => void> = [];

  push(message: SDKUserMessage | null): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(message);
    else this.queue.push(message);
  }

  async *iterate(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      const message = await this.next();
      if (message === null) return;
      yield message;
    }
  }

  private next(): Promise<SDKUserMessage | null> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

function contentBlocks(message: ClaudeMessage): Array<Record<string, unknown>> {
  const content = message.message?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((block): block is Record<string, unknown> => typeof block === "object" && block !== null);
}

function looksAborted(message: ClaudeMessage): boolean {
  if (message.stop_reason === "aborted") return true;
  return typeof message.terminal_reason === "string" && message.terminal_reason.startsWith("aborted");
}

/**
 * Claude Code via `@anthropic-ai/claude-agent-sdk` streaming input.
 * Steer uses a user message with `priority: "now"` and `origin.kind: "human"`,
 * which the SDK documents as the mid-turn redirect. An aborted result that
 * arrives because of that steer is swallowed so the follow-up turn stays
 * attached to the same kennel prompt.
 */
export class ClaudeAdapter implements AgentAdapter {
  readonly kind = "claude" as const;

  /**
   * @param cooldowns When each main model is exhausted until. Shared by every
   *   session this adapter starts, because usage limits are per account.
   */
  constructor(
    private readonly sdk?: ClaudeSdk,
    private readonly cooldowns: ModelCooldowns = new ModelCooldowns(),
  ) {}

  async start(options: AgentStartOptions): Promise<RunningAgent> {
    const sdk = this.sdk ?? (await loadClaudeSdk());
    const bridge = new PromptBridge();
    const queryOptions: Options = {
      cwd: options.cwd,
      includePartialMessages: true,
      settingSources: ["project"],
      // The SDK replaces the process environment, so pass a copy with triage secrets removed.
      env: agentEnv(process.env, { strip: options.stripEnv, extra: options.extraEnv }),
      stderr: (line) => {
        options.onEvent({ type: "error", data: { message: line, stream: "stderr" }, raw: line });
      },
    };
    const plugins = claudePluginDirs();
    if (plugins.length > 0) queryOptions.plugins = plugins.map((path) => ({ type: "local" as const, path }));
    if (options.nativeId) queryOptions.resume = options.nativeId;
    // The control plane normally passes the resolved model and fallback. When it
    // does not (older control plane, direct use), resolve them from this process's
    // environment: claude-fable-5-2 with claude-opus-5-5 as fallback by default.
    const envModels = claudeModelConfig(process.env);
    const resolved = resolveClaudeModels(options.model, envModels);
    const primary = resolved.model;
    const fallbackOption = options.fallbackModel === undefined ? resolved.fallbackModel : options.fallbackModel;
    const fallback = fallbackOption && !sameModel(fallbackOption, primary) ? fallbackOption : null;
    queryOptions.model = primary;
    // Native fallback: Claude Code switches when the main model is overloaded or
    // unavailable, and tries the main model again on the next turn.
    if (fallback) queryOptions.fallbackModel = fallback;
    if (options.permissions.permissionMode) queryOptions.permissionMode = options.permissions.permissionMode;
    if (options.permissions.permissionMode === "bypassPermissions") {
      queryOptions.allowDangerouslySkipPermissions = true;
    }
    if (options.permissions.allowedTools) queryOptions.allowedTools = options.permissions.allowedTools;
    if (options.permissions.disallowedTools) queryOptions.disallowedTools = options.permissions.disallowedTools;
    if (options.testingAddendum) {
      queryOptions.systemPrompt = { type: "preset", preset: "claude_code", append: options.testingAddendum };
    }

    const query = sdk.query({ prompt: bridge.iterate(), options: queryOptions });
    const state: ClaudeState = {
      interruptRequested: false,
      steerSuppress: 0,
      sawResult: false,
      closed: false,
      lastText: null,
      emptyRetried: false,
      emptyTimer: null,
      redeliver: (text) => bridge.push(userMessage(text, false)),
      emptyRetryMs: options.emptyRetryMs ?? EMPTY_TURN_RETRY_MS,
      models: {
        primary,
        fallback,
        current: primary,
        cooldownMs: options.fallbackCooldownMs ?? envModels.fallbackCooldownMs,
        cooldowns: this.cooldowns,
        setModel: async (model) => {
          if (!query.setModel) throw new Error("this Claude SDK cannot switch models mid-session");
          await query.setModel(model);
        },
      },
      fallbackRetried: false,
      exhaustion: null,
    };
    void pumpClaude(query, options, state);

    return {
      nativeId: options.nativeId,
      async deliver(text: string) {
        state.lastText = text;
        state.emptyRetried = false;
        state.fallbackRetried = false;
        state.exhaustion = null;
        await syncModel(state, options);
        bridge.push(userMessage(text, false));
      },
      async steer(text: string) {
        state.steerSuppress += 1;
        bridge.push(userMessage(text, true));
      },
      async interrupt() {
        state.interruptRequested = true;
        await query.interrupt();
      },
      async close() {
        state.closed = true;
        if (state.emptyTimer) clearTimeout(state.emptyTimer);
        bridge.push(null);
        try {
          await query.return?.();
        } catch {
          // The process may already be gone.
        }
        query.close?.();
      },
    };
  }
}

/** How long to wait for a real turn after an empty result before delivering the prompt again. */
export const EMPTY_TURN_RETRY_MS = 20_000;

interface ClaudeState {
  interruptRequested: boolean;
  steerSuppress: number;
  sawResult: boolean;
  closed: boolean;
  /** Text of the prompt being worked on, so an empty turn can be delivered again once. */
  lastText: string | null;
  emptyRetried: boolean;
  emptyTimer: NodeJS.Timeout | null;
  redeliver: (text: string) => void;
  emptyRetryMs: number;
  models: ModelState;
  /** The current prompt already moved to the fallback model once. */
  fallbackRetried: boolean;
  /** Exhaustion signals seen during the current turn. */
  exhaustion: { resetsAt?: number } | null;
}

interface ModelState {
  primary: string;
  fallback: string | null;
  /** Model the Claude session is on now. */
  current: string;
  cooldownMs: number;
  cooldowns: ModelCooldowns;
  setModel: (model: string) => Promise<void>;
}

function notice(options: AgentStartOptions, message: string, modelFallback: Record<string, unknown>): void {
  options.onEvent({ type: "error", data: { message, stream: "kennel", modelFallback }, raw: { message } });
}

/**
 * Before a new prompt: use the fallback while the main model is cooling down
 * (possibly marked by another session), and go back to the main model once
 * the cooldown is over.
 */
async function syncModel(state: ClaudeState, options: AgentStartOptions): Promise<void> {
  const models = state.models;
  if (!models.fallback) return;
  const until = models.cooldowns.activeUntil(models.primary);
  const want = until !== null ? models.fallback : models.primary;
  if (sameModel(want, models.current)) return;
  try {
    await models.setModel(want);
  } catch (err) {
    notice(options, `could not switch model to ${want}: ${err instanceof Error ? err.message : String(err)}`, {
      from: models.current,
      to: want,
      failed: true,
    });
    return;
  }
  const from = models.current;
  models.current = want;
  if (until !== null) {
    notice(options, `${models.primary} is cooling down until ${new Date(until).toISOString()}; using ${want}`, {
      from,
      to: want,
      until: new Date(until).toISOString(),
    });
  } else {
    notice(options, `${models.primary} cooldown is over; switching back from ${from}`, { from, to: want, restored: true });
  }
}

function assistantText(message: ClaudeMessage): string {
  return contentBlocks(message)
    .map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

/** Record signals that the main model is exhausted. Only acted on if the turn then fails. */
function noteExhaustion(message: ClaudeMessage, state: ClaudeState): void {
  if (message.type === "assistant" && message.error) {
    if (isExhaustionError(message.error) || isExhaustionText(assistantText(message))) state.exhaustion ??= {};
    return;
  }
  if (message.type === "rate_limit_event" && message.rate_limit_info?.status === "rejected") {
    const resetsAt = message.rate_limit_info.resetsAt;
    state.exhaustion = { ...(state.exhaustion ?? {}), ...(typeof resetsAt === "number" ? { resetsAt } : {}) };
  }
}

function resultFailed(message: ClaudeMessage): boolean {
  return Boolean(message.is_error) || (message.subtype !== undefined && message.subtype !== "success");
}

/**
 * A failed turn on the main model caused by exhaustion (usage limit, rate
 * limit, quota, overload) moves the session to the fallback model and delivers
 * the same prompt again, at most once per prompt. Other failures, interrupts,
 * steers and failures on the fallback model are reported as they are.
 */
function shouldFallBack(message: ClaudeMessage, state: ClaudeState): boolean {
  const models = state.models;
  if (message.type !== "result" || !resultFailed(message)) return false;
  if (!models.fallback || !sameModel(models.current, models.primary)) return false;
  if (state.fallbackRetried || state.lastText === null || state.closed) return false;
  if (state.interruptRequested || state.steerSuppress > 0 || looksAborted(message)) return false;
  if (state.exhaustion) return true;
  return isExhaustionText(message.result) || (message.errors ?? []).some((error) => isExhaustionText(error));
}

function fallBack(message: ClaudeMessage, options: AgentStartOptions, state: ClaudeState): void {
  const models = state.models;
  const fallback = models.fallback!;
  const text = state.lastText!;
  const from = models.current;
  const until = cooldownUntil(models.cooldowns.clock(), models.cooldownMs, state.exhaustion?.resetsAt);
  models.cooldowns.mark(models.primary, until);
  state.fallbackRetried = true;
  state.exhaustion = null;
  const reason = String(message.result ?? message.errors?.join("; ") ?? "model exhausted").slice(0, 300);
  notice(
    options,
    `${from} is exhausted (${reason}); retrying this prompt on ${fallback} and staying on it until ${new Date(until).toISOString()}`,
    { from, to: fallback, until: new Date(until).toISOString(), reason },
  );
  void (async () => {
    try {
      await models.setModel(fallback);
      models.current = fallback;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      options.onEvent({
        type: "turn_completed",
        data: { status: "failed", error: `${reason}; switching to ${fallback} failed: ${error}`, model: from },
        raw: message,
      });
      state.sawResult = true;
      return;
    }
    if (!state.closed) state.redeliver(text);
  })();
}

/**
 * A resumed Claude session can answer a prompt with a `result` that ran zero
 * model turns and used zero tokens (seen after a sandbox was torn down with
 * background work pending). Reporting that as "completed" looks like the agent
 * finished. Instead: swallow it, and if no real turn starts within
 * EMPTY_TURN_RETRY_MS deliver the same prompt once more. A second empty result
 * is reported as a failed turn, never as a silent success.
 */
export function isEmptyResult(message: ClaudeMessage): boolean {
  if (message.type !== "result" || message.is_error) return false;
  if (message.subtype !== undefined && message.subtype !== "success") return false;
  const usage = (message.usage ?? {}) as Record<string, unknown>;
  const output = Number(usage.output_tokens ?? 0);
  const input = Number(usage.input_tokens ?? 0) + Number(usage.cache_read_input_tokens ?? 0);
  return (message.num_turns ?? 0) === 0 && output === 0 && input === 0;
}

async function pumpClaude(query: ClaudeQuery, options: AgentStartOptions, state: ClaudeState): Promise<void> {
  let nativeId = options.nativeId;
  try {
    for await (const item of query) {
      const message = item as ClaudeMessage;
      if (message.session_id && message.session_id !== nativeId) {
        nativeId = message.session_id;
        options.onNativeId(message.session_id);
      }
      if (state.emptyTimer && (message.type === "assistant" || message.type === "stream_event")) {
        // The real turn started on its own; no need to deliver again.
        clearTimeout(state.emptyTimer);
        state.emptyTimer = null;
      }
      if (isEmptyResult(message) && !state.interruptRequested && state.steerSuppress === 0) {
        if (!state.emptyRetried && state.lastText !== null) {
          state.emptyRetried = true;
          const text = state.lastText;
          options.onEvent({
            type: "error",
            data: { message: "agent returned an empty turn (0 model turns, 0 tokens); waiting, then delivering the prompt again", stream: "kennel" },
            raw: message,
          });
          if (state.emptyTimer) clearTimeout(state.emptyTimer);
          state.emptyTimer = setTimeout(() => {
            state.emptyTimer = null;
            if (!state.closed) state.redeliver(text);
          }, state.emptyRetryMs);
          continue;
        }
        state.sawResult = true;
        options.onEvent({
          type: "turn_completed",
          data: {
            status: "failed",
            error: "agent returned an empty turn twice (0 model turns, 0 tokens)",
            usage: message.usage,
            numTurns: message.num_turns,
            subtype: message.subtype,
          },
          raw: message,
        });
        continue;
      }
      noteExhaustion(message, state);
      if (shouldFallBack(message, state)) {
        fallBack(message, options, state);
        continue;
      }
      if (message.type === "result") state.exhaustion = null;
      for (const event of normalizeClaude(message, state)) {
        if (event.type === "turn_completed") {
          state.sawResult = true;
          event.data.model = state.models.current;
          if (state.fallbackRetried) event.data.modelFallback = true;
        }
        options.onEvent(event);
      }
    }
  } catch (err) {
    if (state.sawResult) return;
    const message = err instanceof Error ? err.message : String(err);
    options.onEvent({ type: "error", data: { message, fatal: true }, raw: { message } });
    options.onEvent({
      type: "turn_completed",
      data: { status: "failed", error: message, processExited: true },
      raw: { message },
    });
  }
}

function normalizeClaude(
  message: ClaudeMessage,
  state: { interruptRequested: boolean; steerSuppress: number },
): AgentEvent[] {
  if (message.type === "stream_event") {
    const delta = message.event?.delta;
    if (message.event?.type === "content_block_delta" && delta?.type === "text_delta" && delta.text) {
      return [{ type: "message_delta", data: { text: delta.text }, raw: message }];
    }
    return [];
  }
  if (message.type === "assistant") {
    const events: AgentEvent[] = [];
    for (const block of contentBlocks(message)) {
      if (block.type === "tool_use") {
        events.push({
          type: "tool_call",
          data: {
            toolUseId: String(block.id ?? ""),
            name: String(block.name ?? "tool"),
            input: block.input ?? {},
          },
          raw: message,
        });
      }
    }
    return events;
  }
  if (message.type === "user") {
    const events: AgentEvent[] = [];
    for (const block of contentBlocks(message)) {
      if (block.type === "tool_result") {
        events.push({
          type: "tool_result",
          data: {
            toolUseId: String(block.tool_use_id ?? ""),
            output: block.content ?? "",
            isError: Boolean(block.is_error),
          },
          raw: message,
        });
      }
    }
    return events;
  }
  if (message.type === "result") {
    const aborted = looksAborted(message) || state.interruptRequested;
    if (state.steerSuppress > 0 && aborted && !state.interruptRequested) {
      state.steerSuppress -= 1;
      return [];
    }
    state.steerSuppress = 0;
    const failed = Boolean(message.is_error) || (message.subtype !== undefined && message.subtype !== "success");
    const status = state.interruptRequested || aborted ? "interrupted" : failed ? "failed" : "completed";
    state.interruptRequested = false;
    return [
      {
        type: "turn_completed",
        data: {
          status,
          result: message.result,
          usage: message.usage,
          costUsd: message.total_cost_usd,
          modelUsage: message.modelUsage,
          numTurns: message.num_turns,
          subtype: message.subtype,
          errors: message.errors,
        },
        raw: message,
      },
    ];
  }
  return [];
}

/**
 * Local Claude Code plugins loaded into every session. settingSources is
 * ["project"], so ~/.claude/skills is not read; plugins are how shared skills
 * (agent-skills/tago-ui: UI house style plus vetted frontend skills) reach the
 * agent. KENNEL_CLAUDE_PLUGIN_DIRS (colon-separated) overrides the default;
 * set it to an empty string to load none. Missing directories are skipped.
 */
export function claudePluginDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env.KENNEL_CLAUDE_PLUGIN_DIRS;
  const dirs =
    configured !== undefined
      ? configured.split(":").map((dir) => dir.trim()).filter(Boolean)
      : [fileURLToPath(new URL("../../../../agent-skills/tago-ui", import.meta.url))];
  return dirs.filter((dir) => existsSync(dir));
}

async function loadClaudeSdk(): Promise<ClaudeSdk> {
  const mod = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as ClaudeSdk;
  return { query: mod.query.bind(mod) };
}
