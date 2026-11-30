/**
 * Turn a session's prompts and normalized events into task samples: one per
 * completed turn, with its real active duration and what the turn produced.
 */

import { normalizeRepo, round } from "./features.js";

export interface TaskSample {
  sessionId: string;
  promptId: string;
  repo: string | null;
  agent: string;
  model: string | null;
  /** The brief the turn was started with. */
  text: string;
  /** "prompt" when the original brief is known, "result" when only the agent's final report was available. */
  textSource: "prompt" | "result";
  startedAt: string;
  finishedAt: string;
  wallMinutes: number;
  /** Wall time minus gaps longer than the idle threshold. */
  activeMinutes: number;
  idleExcludedMinutes: number;
  numTurns: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  /** Distinct files edited or written during the turn. */
  filesChanged: number;
  /** Approximate changed lines from edit and write tool inputs. */
  diffLines: number;
  /** Optional git shortstat for the session branch, filled in by a backfill when a clone is available. */
  gitDiff?: { files: number; insertions: number; deletions: number } | null;
  e2e: boolean;
  ui: boolean;
  steers: number;
}

export interface ExcludedTurn {
  sessionId: string;
  promptId: string | null;
  reason: "interrupted" | "errored" | "no_text" | "autonomous" | "too_short";
}

export interface HistoryEvent {
  id: number;
  type: string;
  createdAt: string;
  data: Record<string, unknown>;
}

export interface HistorySession {
  id: string;
  repo: string;
  agent: string;
  model: string | null;
}

export interface HistoryPrompt {
  id: string;
  text: string;
  mode?: string;
}

export interface BuildOptions {
  /** Gaps between consecutive events longer than this are treated as idle. Default 20 minutes. */
  idleGapMs?: number;
  /** Use the agent's final report as the text when the prompt text is unknown. Default false. */
  allowResultFallback?: boolean;
  /** Tasks shorter than this (minutes of active time) are dropped as acknowledgements. Default 1. */
  minActiveMinutes?: number;
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "fileChange", "apply_patch"]);
const UI_FILE = /\.(tsx|jsx|css|scss|html|vue|svelte)$/i;

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function lines(value: unknown): number {
  return typeof value === "string" ? value.split("\n").length : num(value) ?? 0;
}

interface OpenTurn {
  promptId: string;
  startedAt: string;
  finishedAt: string | null;
  times: number[];
  files: Set<string>;
  diffLines: number;
  e2e: boolean;
  ui: boolean;
  steers: number;
  errored: boolean;
  numTurns: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  result: string | null;
  /** A background continuation turn is in progress. */
  continuing: boolean;
}

function add(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return a + b;
}

function noteTool(turn: OpenTurn, data: Record<string, unknown>): void {
  const name = typeof data.name === "string" ? data.name : "";
  const input = (data.input ?? {}) as Record<string, unknown> | unknown[];
  if (EDIT_TOOLS.has(name)) {
    const changes = Array.isArray(input) ? input : [input];
    for (const change of changes) {
      if (!change || typeof change !== "object") continue;
      const c = change as Record<string, unknown>;
      const file = typeof c.file_path === "string" ? c.file_path : typeof c.path === "string" ? c.path : null;
      if (file) {
        turn.files.add(file);
        if (UI_FILE.test(file)) turn.ui = true;
      }
      turn.diffLines += lines(c.old_string ?? c.oldLines) + lines(c.new_string ?? c.newLines) + lines(c.content ?? c.contentLines) + lines(c.diff);
      if (Array.isArray(c.edits)) turn.diffLines += c.edits.length;
      else turn.diffLines += num(c.edits) ?? 0;
    }
    return;
  }
  const command = !Array.isArray(input) && typeof input.command === "string" ? input.command : Array.isArray((input as Record<string, unknown>).command) ? ((input as Record<string, unknown>).command as unknown[]).join(" ") : "";
  if (/playwright|\be2e\b/i.test(command)) turn.e2e = true;
  const read = !Array.isArray(input) && typeof input.file_path === "string" ? input.file_path : "";
  if (/\.png$/i.test(read)) turn.ui = true;
}

/**
 * Walk events in id order. A task opens on a status=running event that names
 * a promptId (and is not a steer) and its first turn closes on the
 * turn_completed for that promptId. Claude can keep working after that in
 * background continuation turns (status running with autonomous=true, then a
 * turn_completed without a promptId); those extend the same task until the
 * next prompt starts. Only tasks whose turns all completed become samples.
 * Active time is first start to last finish minus any gap between consecutive
 * events longer than idleGapMs.
 */
export function buildTaskSamples(
  session: HistorySession,
  prompts: HistoryPrompt[],
  events: HistoryEvent[],
  opts: BuildOptions = {},
): { samples: TaskSample[]; excluded: ExcludedTurn[] } {
  const idleGapMs = opts.idleGapMs ?? 20 * 60_000;
  const minActive = opts.minActiveMinutes ?? 1;
  const texts = new Map(prompts.filter((p) => p.mode !== "steer").map((p) => [p.id, p.text]));
  const samples: TaskSample[] = [];
  const excluded: ExcludedTurn[] = [];
  const seen = new Set<string>();
  const sorted = [...events].sort((a, b) => a.id - b.id);
  let open: OpenTurn | null = null;
  /** First turn finished; the task may still get continuation turns. */
  let done: OpenTurn | null = null;

  const finalize = (task: OpenTurn) => {
    if (seen.has(task.promptId)) return;
    seen.add(task.promptId);
    if (task.errored || !task.finishedAt) {
      excluded.push({ sessionId: session.id, promptId: task.promptId, reason: "errored" });
      return;
    }
    let text = texts.get(task.promptId);
    let textSource: TaskSample["textSource"] = "prompt";
    if (!text && opts.allowResultFallback && task.result?.trim()) {
      text = task.result;
      textSource = "result";
    }
    if (!text) {
      excluded.push({ sessionId: session.id, promptId: task.promptId, reason: "no_text" });
      return;
    }
    const end = Date.parse(task.finishedAt);
    const times = task.times.filter((t) => t <= end);
    let idle = 0;
    for (let i = 1; i < times.length; i += 1) {
      const gap = (times[i] ?? 0) - (times[i - 1] ?? 0);
      if (gap > idleGapMs) idle += gap;
    }
    const wall = end - Date.parse(task.startedAt);
    const active = (wall - idle) / 60_000;
    if (active < minActive) {
      excluded.push({ sessionId: session.id, promptId: task.promptId, reason: "too_short" });
      return;
    }
    samples.push({
      sessionId: session.id,
      promptId: task.promptId,
      repo: normalizeRepo(session.repo),
      agent: session.agent,
      model: session.model,
      text,
      textSource,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      wallMinutes: round(wall / 60_000, 2),
      activeMinutes: round(active, 2),
      idleExcludedMinutes: round(idle / 60_000, 2),
      numTurns: task.numTurns,
      outputTokens: task.outputTokens,
      costUsd: task.costUsd === null ? null : round(task.costUsd, 4),
      filesChanged: task.files.size,
      diffLines: task.diffLines,
      e2e: task.e2e,
      ui: task.ui,
      steers: task.steers,
    });
  };

  const absorb = (task: OpenTurn, data: Record<string, unknown>, createdAt: string) => {
    const usage = (data.usage ?? {}) as Record<string, unknown>;
    task.finishedAt = createdAt;
    task.numTurns = add(task.numTurns, num(data.numTurns));
    task.outputTokens = add(task.outputTokens, num(usage.output_tokens) ?? num(usage.outputTokens));
    task.costUsd = add(task.costUsd, num(data.costUsd));
    if (typeof data.result === "string" && data.result.trim()) task.result = data.result;
  };

  for (const event of sorted) {
    const t = Date.parse(event.createdAt);
    const data = event.data ?? {};
    if (event.type === "status" && data.state === "running") {
      if (open) open.times.push(t);
      if (typeof data.steer === "string") {
        if (open) open.steers += 1;
        continue;
      }
      if (data.autonomous === true) {
        if (!open && done) {
          open = done;
          done = null;
          open.continuing = true;
          open.times.push(t);
        }
        continue;
      }
      if (typeof data.promptId !== "string") continue;
      // While a task is open, a running event for another prompt is that prompt being queued behind it.
      if (open) continue;
      if (done) {
        finalize(done);
        done = null;
      }
      open = {
        promptId: data.promptId, startedAt: event.createdAt, finishedAt: null, times: [t], files: new Set(), diffLines: 0,
        e2e: false, ui: false, steers: 0, errored: false, numTurns: null, outputTokens: null, costUsd: null, result: null, continuing: false,
      };
      continue;
    }
    if (!open) {
      if (event.type === "turn_completed" && typeof data.promptId !== "string" && !done) {
        excluded.push({ sessionId: session.id, promptId: null, reason: "autonomous" });
      }
      continue;
    }
    if (event.type === "status" && (data.state === "error" || data.state === "stopped")) {
      excluded.push({ sessionId: session.id, promptId: open.promptId, reason: data.state === "error" ? "errored" : "interrupted" });
      seen.add(open.promptId);
      open = null;
      continue;
    }
    open.times.push(t);
    if (event.type === "tool_call") noteTool(open, data);
    if (event.type === "error" && data.fatal === true) open.errored = true;
    if (event.type !== "turn_completed") continue;
    if (open.continuing ? typeof data.promptId === "string" : data.promptId !== undefined && data.promptId !== open.promptId) continue;
    const task: OpenTurn = open;
    open = null;
    if (data.status === "interrupted") {
      excluded.push({ sessionId: session.id, promptId: task.promptId, reason: "interrupted" });
      seen.add(task.promptId);
      continue;
    }
    if (data.status !== "completed" || task.errored || (typeof data.subtype === "string" && data.subtype !== "success")) {
      excluded.push({ sessionId: session.id, promptId: task.promptId, reason: "errored" });
      seen.add(task.promptId);
      continue;
    }
    absorb(task, data, event.createdAt);
    task.continuing = false;
    done = task;
  }
  if (done) finalize(done);
  return { samples, excluded };
}
