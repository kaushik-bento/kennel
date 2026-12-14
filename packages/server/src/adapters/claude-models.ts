/**
 * Default and fallback models for Claude sessions.
 *
 * Every Claude session runs on `claude-opus-5-5` (Claude Opus 5.5) unless the
 * session sets `model`. `claude-fable-5-2` (Claude Fable 5.2) is the fallback in
 * two layers:
 *
 * 1. Native: the Agent SDK `fallbackModel` option (CLI `--fallback-model`). Claude
 *    Code switches to it when the main model is overloaded or unavailable and
 *    tries the main model again at the start of the next turn.
 * 2. Kennel: when a turn still fails because the main model is exhausted
 *    (subscription usage limit, 429 rate limit, quota, 529 overloaded), the
 *    adapter switches the same Claude session to the fallback model, delivers
 *    the prompt once more, and stays on the fallback until a cooldown ends.
 *
 * Model IDs are full IDs, not aliases, so a session's model does not move when
 * an alias is repointed.
 */

export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";
export const DEFAULT_CLAUDE_FALLBACK_MODEL = "claude-fable-5-2";
/** How long to stay on the fallback when the error does not say when the limit resets. */
export const DEFAULT_CLAUDE_FALLBACK_COOLDOWN_MS = 60 * 60 * 1000;

export interface ClaudeModelConfig {
  /** Model for sessions without an explicit `model`. */
  defaultModel: string;
  /** Fallback model. Null disables both native and kennel fallback. */
  fallbackModel: string | null;
  /** Cooldown after an exhaustion fallback when no reset time is known. */
  fallbackCooldownMs: number;
}

/**
 * KENNEL_CLAUDE_DEFAULT_MODEL (legacy name KENNEL_CLAUDE_MODEL) sets the default,
 * KENNEL_CLAUDE_FALLBACK_MODEL the fallback (empty string or "none" disables it),
 * KENNEL_CLAUDE_FALLBACK_COOLDOWN_MS the cooldown.
 */
export function claudeModelConfig(env: NodeJS.ProcessEnv = process.env): ClaudeModelConfig {
  const defaultModel = (env.KENNEL_CLAUDE_DEFAULT_MODEL || env.KENNEL_CLAUDE_MODEL || DEFAULT_CLAUDE_MODEL).trim();
  const rawFallback = env.KENNEL_CLAUDE_FALLBACK_MODEL;
  const fallback = rawFallback === undefined ? DEFAULT_CLAUDE_FALLBACK_MODEL : rawFallback.trim();
  const rawCooldown = env.KENNEL_CLAUDE_FALLBACK_COOLDOWN_MS;
  const cooldown = rawCooldown ? Number(rawCooldown) : DEFAULT_CLAUDE_FALLBACK_COOLDOWN_MS;
  if (!Number.isFinite(cooldown) || cooldown < 0) {
    throw new Error(`invalid KENNEL_CLAUDE_FALLBACK_COOLDOWN_MS: ${rawCooldown}`);
  }
  return {
    defaultModel,
    fallbackModel: fallback === "" || fallback.toLowerCase() === "none" ? null : fallback,
    fallbackCooldownMs: cooldown,
  };
}

export interface ResolvedClaudeModels {
  model: string;
  /** Null when fallback is disabled or the same as the main model. */
  fallbackModel: string | null;
}

/** The session's explicit model wins; otherwise the configured default. */
export function resolveClaudeModels(sessionModel: string | null | undefined, config: ClaudeModelConfig): ResolvedClaudeModels {
  const model = sessionModel?.trim() || config.defaultModel;
  const fallback = config.fallbackModel;
  return { model, fallbackModel: fallback && !sameModel(fallback, model) ? fallback : null };
}

export function sameModel(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Usage-limit, rate-limit, quota and overload wording from Claude Code and the
 * API. Matched only against the text of a failed turn's result or of an
 * assistant message the SDK marked as an API error, never against tool output.
 */
const EXHAUSTION_TEXT = new RegExp(
  [
    "usage limit",
    "hit your (?:usage |session |weekly )?limit",
    "reached your (?:usage |session |weekly )?limit",
    "out of (?:extra )?usage",
    "requires usage credits",
    "rate[ _-]?limit(?:ed| exceeded| reached|_error)?\\b",
    "too many requests",
    "(?:status|error|code)\\W{0,3}(?:429|529)\\b",
    "overloaded",
    "quota (?:exceeded|reached)",
    "exceeded (?:your )?quota",
  ].join("|"),
  "i",
);

/** SDKAssistantMessageError values that mean "this model is exhausted or busy". */
const EXHAUSTION_ERRORS = new Set(["rate_limit", "overloaded"]);

export function isExhaustionError(code: unknown): boolean {
  return typeof code === "string" && EXHAUSTION_ERRORS.has(code);
}

export function isExhaustionText(text: unknown): boolean {
  return typeof text === "string" && EXHAUSTION_TEXT.test(text);
}

/** Cooldown end: the reset time the API reported (unix seconds) when it is in the future, else now + cooldown. */
export function cooldownUntil(now: number, cooldownMs: number, resetsAtSeconds?: number | null): number {
  if (typeof resetsAtSeconds === "number" && Number.isFinite(resetsAtSeconds)) {
    const resetMs = resetsAtSeconds * 1000;
    if (resetMs > now) return resetMs;
  }
  return now + cooldownMs;
}

/**
 * When each main model is exhausted until. Shared by every session one adapter
 * runs (usage limits are per account), so a second session starts on the
 * fallback instead of failing a turn first.
 */
export class ModelCooldowns {
  private readonly until = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  mark(model: string, untilMs: number): void {
    const key = model.toLowerCase();
    this.until.set(key, Math.max(untilMs, this.until.get(key) ?? 0));
  }

  /** Epoch ms the model is exhausted until, or null when it is usable. */
  activeUntil(model: string): number | null {
    const key = model.toLowerCase();
    const until = this.until.get(key);
    if (until === undefined) return null;
    if (until <= this.now()) {
      this.until.delete(key);
      return null;
    }
    return until;
  }

  clock(): number {
    return this.now();
  }
}
