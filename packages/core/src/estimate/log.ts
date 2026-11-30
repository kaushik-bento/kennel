/**
 * Estimate log helpers: what is stored about a brief (a hash and a redacted
 * label, never the brief), accuracy statistics over logged estimates, and a
 * time-respecting backfill that replays history as it was known at the time.
 */

import { createHash } from "node:crypto";
import { round } from "./features.js";
import { TaskEstimator, type EstimatorParams, type TaskEstimate } from "./estimator.js";
import type { TaskSample } from "./history.js";

export type EstimateSource = "live" | "backfill";

/** Only these fields of each matched sample are stored with an estimate. No prompt text. */
export interface EstimateComparable {
  sessionId: string;
  promptId: string;
  activeMinutes: number;
  score: number;
}

/** sha256 hex of the trimmed brief. */
export function briefHash(brief: string): string {
  return createHash("sha256").update(brief.trim()).digest("hex");
}

const REDACTED = "[redacted]";

/**
 * Replace anything that looks like a credential: Bearer tokens, key=value
 * secrets, sk-/ghp_-style API keys, long hex runs, and long base64-like runs
 * that mix upper case, lower case and digits (so ordinary words and paths survive).
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+\S+/gi, `Bearer ${REDACTED}`)
    .replace(/\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, `$1$2${REDACTED}`)
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, REDACTED)
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{6,}/g, REDACTED)
    .replace(/\bgithub_pat_[A-Za-z0-9_]{6,}/g, REDACTED)
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{6,}/g, REDACTED)
    .replace(/\bAKIA[0-9A-Z]{12,}/g, REDACTED)
    .replace(/[A-Za-z0-9+/_-]{24,}={0,2}/g, (run) => {
      if (/^[A-Fa-f0-9]+$/.test(run)) return REDACTED;
      if (/[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run)) return REDACTED;
      return run;
    });
}

/** First ~80 characters of the brief on one line, whitespace collapsed, secrets redacted. */
export function briefLabel(brief: string, max = 80): string {
  const line = redactSecrets(brief.replace(/\s+/g, " ").trim());
  if (line.length <= max) return line;
  // Do not cut a redaction marker in half.
  let cut = line.slice(0, max);
  const open = cut.lastIndexOf("[");
  if (open >= 0 && !cut.slice(open).includes("]") && line.startsWith(REDACTED, open)) cut = cut.slice(0, open);
  return `${cut.trimEnd()}…`;
}

export function estimateComparables(estimate: TaskEstimate): EstimateComparable[] {
  return estimate.matches.map((m) => ({ sessionId: m.sessionId, promptId: m.promptId, activeMinutes: m.activeMinutes, score: m.similarity }));
}

/** Error fields for an estimate once the actual is known. */
export function estimateError(p50Minutes: number, p80Minutes: number, actualActiveMinutes: number): {
  errorMinutes: number;
  absErrorMinutes: number;
  withinP80: boolean;
} {
  const error = round(actualActiveMinutes - p50Minutes, 2);
  return { errorMinutes: error, absErrorMinutes: round(Math.abs(error), 2), withinP80: actualActiveMinutes <= p80Minutes };
}

export interface EstimateStats {
  /** Estimates in the set. */
  count: number;
  /** Estimates with a known actual duration. The fields below are over these only, and null when there are none. */
  withActual: number;
  medianAbsErrorMinutes: number | null;
  meanAbsErrorMinutes: number | null;
  /** Mean of (actual - p50). Positive means tasks took longer than the p50. */
  meanErrorMinutes: number | null;
  /** Share of estimates whose actual was at or under p80. */
  p80Coverage: number | null;
  /** Median of actual / p50. */
  medianRatio: number | null;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

function mean(xs: number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}

const r = (n: number | null, digits: number) => (n === null ? null : round(n, digits));

export function estimateStats(rows: Array<{ p50Minutes: number; p80Minutes: number; actualActiveMinutes: number | null }>): EstimateStats {
  const done = rows.filter((row): row is { p50Minutes: number; p80Minutes: number; actualActiveMinutes: number } => typeof row.actualActiveMinutes === "number");
  const errors = done.map((row) => row.actualActiveMinutes - row.p50Minutes);
  const abs = errors.map((e) => Math.abs(e));
  return {
    count: rows.length,
    withActual: done.length,
    medianAbsErrorMinutes: r(median(abs), 2),
    meanAbsErrorMinutes: r(mean(abs), 2),
    meanErrorMinutes: r(mean(errors), 2),
    p80Coverage: done.length === 0 ? null : round(done.filter((row) => row.actualActiveMinutes <= row.p80Minutes).length / done.length, 3),
    medianRatio: r(median(done.filter((row) => row.p50Minutes > 0).map((row) => row.actualActiveMinutes / row.p50Minutes)), 3),
  };
}

export interface BackfillRow {
  sample: TaskSample;
  /** The estimate as it would have been made when the sample started. */
  estimate: TaskEstimate;
  /** Usable samples that finished strictly before this one started; the estimator saw only these. */
  historySize: number;
  actualActiveMinutes: number;
  actualWallMinutes: number;
}

export interface BackfillReport {
  rows: BackfillRow[];
  /** Samples considered (after the include filter). */
  considered: number;
  /** Samples skipped because fewer than minHistory samples had finished before they started. */
  skipped: number;
}

export interface BackfillOptions {
  /** Minimum samples finished before the target started needed to estimate. Default 5. */
  minHistory?: number;
  /** Only produce rows for samples this returns true for. Earlier history still uses every sample. */
  include?: (sample: TaskSample) => boolean;
}

function byStart(a: TaskSample, b: TaskSample): number {
  return a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.promptId < b.promptId ? -1 : a.promptId > b.promptId ? 1 : 0;
}

/**
 * Replay history in start order. Each sample is estimated from a fresh
 * TaskEstimator built only from samples that had finished strictly before it
 * started (finishedAt < startedAt), i.e. whose duration was actually known at
 * the time. Samples still running then, later prompts (including later prompts
 * in the same session) and the sample itself can never leak into its estimate.
 */
export function backfillEstimates(samples: TaskSample[], params: Partial<EstimatorParams> = {}, opts: BackfillOptions = {}): BackfillReport {
  const minHistory = opts.minHistory ?? 5;
  const usable = samples.filter((s) => s.activeMinutes > 0).sort(byStart);
  const rows: BackfillRow[] = [];
  let considered = 0;
  let skipped = 0;
  for (const sample of usable) {
    if (opts.include && !opts.include(sample)) continue;
    considered += 1;
    const t = Date.parse(sample.startedAt);
    const earlier = usable.filter((s) => Date.parse(s.finishedAt) < t);
    if (earlier.length < minHistory) {
      skipped += 1;
      continue;
    }
    const estimator = new TaskEstimator(earlier, params);
    const estimate = estimator.estimate({ brief: sample.text, ...(sample.repo ? { repo: sample.repo } : {}), agent: sample.agent });
    rows.push({
      sample,
      estimate,
      historySize: earlier.length,
      actualActiveMinutes: sample.activeMinutes,
      actualWallMinutes: sample.wallMinutes,
    });
  }
  return { rows, considered, skipped };
}
