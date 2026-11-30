#!/usr/bin/env node
/**
 * kennel-estimate: run the deterministic task estimator from a shell.
 *
 *   kennel-estimate history --out history.json [--prompts prompts.json] [--result-fallback]
 *   kennel-estimate loo [--history history.json] [--calibrate]
 *   kennel-estimate estimate "brief text" [--repo org/name] [--agent claude] [--k 5] [--history history.json]
 *   kennel-estimate backfill [--history history.json] [--replace]
 *
 * Without --history it reads the live server (KENNEL_URL, KENNEL_TOKEN, and
 * optional CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET). It only issues GET
 * requests, except `backfill` without --history, which asks the server to
 * write backfill rows to its estimate log (POST /estimates/backfill). With
 * --history, `backfill` replays the file locally and only prints the result. When the server predates GET /history, it rebuilds history from
 * /sessions and each session's events; prompt text is not in the event log, so
 * pass --prompts (a JSON map of promptId to text, or [{id, text}]) and/or
 * --result-fallback to use each turn's final report as the text.
 */
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  backfillEstimates,
  buildTaskSamples,
  estimateStats,
  calibrate,
  leaveOneOut,
  TaskEstimator,
  type HistoryEvent,
  type HistoryPrompt,
  type SessionView,
  type TaskHistory,
} from "@kennel/core";

interface Args {
  command: string;
  positional: string[];
  flags: Map<string, string | true>;
}

function parseArgs(argv: string[]): Args {
  const [command = "help", ...rest] = argv;
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? "";
    if (arg.startsWith("--")) {
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags.set(arg.slice(2), next);
        i += 1;
      } else flags.set(arg.slice(2), true);
    } else positional.push(arg);
  }
  return { command, positional, flags };
}

function str(flags: Args["flags"], name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function headers(): Record<string, string> {
  const token = process.env.KENNEL_TOKEN;
  if (!token) throw new Error("KENNEL_TOKEN is required to read the live server");
  const h: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
    h["CF-Access-Client-Id"] = process.env.CF_ACCESS_CLIENT_ID;
    h["CF-Access-Client-Secret"] = process.env.CF_ACCESS_CLIENT_SECRET;
  }
  return h;
}

async function get<T>(path: string): Promise<{ status: number; body: T | null }> {
  const base = process.env.KENNEL_URL ?? "http://127.0.0.1:8787";
  const res = await fetch(new URL(path, base), { headers: headers() });
  if (!res.ok) return { status: res.status, body: null };
  return { status: res.status, body: (await res.json()) as T };
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const base = process.env.KENNEL_URL ?? "http://127.0.0.1:8787";
  const res = await fetch(new URL(path, base), {
    method: "POST",
    headers: { ...headers(), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST ${path} failed with ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}

/** Replay a history file the way the server's backfill does and summarise the error. Writes nothing. */
export function backfillSummary(h: TaskHistory): { samples: number; estimated: number; skipped: number; stats: ReturnType<typeof estimateStats> } {
  const report = backfillEstimates(h.samples);
  const stats = estimateStats(
    report.rows.map((row) => ({ p50Minutes: row.estimate.p50Minutes, p80Minutes: row.estimate.p80Minutes, actualActiveMinutes: row.actualActiveMinutes })),
  );
  return { samples: report.considered, estimated: report.rows.length, skipped: report.skipped, stats };
}

async function loadPrompts(file: string | undefined): Promise<HistoryPrompt[]> {
  if (!file) return [];
  const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
  if (Array.isArray(parsed)) return parsed as HistoryPrompt[];
  return Object.entries(parsed as Record<string, string>).map(([id, text]) => ({ id, text }));
}

export async function liveHistory(opts: { prompts?: HistoryPrompt[]; resultFallback?: boolean }): Promise<TaskHistory & { source: string }> {
  const direct = await get<TaskHistory>("/history");
  if (direct.status === 200 && direct.body) return { ...direct.body, source: "GET /history" };
  const listed = await get<{ sessions: SessionView[] }>("/sessions");
  if (!listed.body) throw new Error(`GET /sessions failed with ${listed.status}`);
  const history: TaskHistory = { samples: [], excluded: [] };
  const types = "status,turn_completed,error,tool_call,tool_result,message_delta";
  for (const session of listed.body.sessions) {
    const events: HistoryEvent[] = [];
    let after = 0;
    for (;;) {
      const page = await get<{ events: HistoryEvent[]; cursor: number }>(
        `/sessions/${encodeURIComponent(session.id)}/events?after=${after}&limit=500&types=${types}`,
      );
      if (!page.body) throw new Error(`events for ${session.id} failed with ${page.status}`);
      for (const e of page.body.events) {
        const keep = e.type === "status" || e.type === "turn_completed" || e.type === "error" || e.type === "tool_call";
        events.push({ id: e.id, type: e.type, createdAt: e.createdAt, data: keep ? e.data : {} });
      }
      if (page.body.events.length < 500) break;
      after = page.body.cursor;
    }
    const built = buildTaskSamples(
      { id: session.id, repo: session.repo, agent: session.agent, model: session.model },
      opts.prompts ?? [],
      events,
      { allowResultFallback: Boolean(opts.resultFallback) },
    );
    history.samples.push(...built.samples);
    history.excluded.push(...built.excluded);
  }
  history.samples.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.promptId < b.promptId ? -1 : 1));
  return { ...history, source: "rebuilt from /sessions + events" };
}

async function history(args: Args): Promise<TaskHistory> {
  const file = str(args.flags, "history");
  if (file) return JSON.parse(await readFile(file, "utf8")) as TaskHistory;
  return liveHistory({ prompts: await loadPrompts(str(args.flags, "prompts")), resultFallback: args.flags.has("result-fallback") });
}

export async function estimateCli(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  if (args.command === "history") {
    const h = await history(args);
    const out = str(args.flags, "out");
    const text = JSON.stringify(h, null, 2);
    if (out) {
      await writeFile(out, text + "\n");
      console.log(`${h.samples.length} samples, ${h.excluded.length} excluded -> ${out}`);
    } else console.log(text);
    return;
  }
  if (args.command === "loo") {
    const h = await history(args);
    const report = args.flags.has("calibrate") ? calibrate(h.samples).best : leaveOneOut(h.samples);
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (args.command === "estimate") {
    const brief = args.positional.join(" ").trim();
    if (!brief) throw new Error('usage: kennel-estimate estimate "brief" [--repo r] [--agent a]');
    const h = await history(args);
    const k = str(args.flags, "k");
    const repo = str(args.flags, "repo");
    const agent = str(args.flags, "agent");
    const result = new TaskEstimator(h.samples).estimate({
      brief,
      ...(repo ? { repo } : {}),
      ...(agent ? { agent } : {}),
      ...(k ? { k: Number(k) } : {}),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (args.command === "backfill") {
    const file = str(args.flags, "history");
    if (file) {
      console.log(JSON.stringify(backfillSummary(JSON.parse(await readFile(file, "utf8")) as TaskHistory), null, 2));
      return;
    }
    console.log(JSON.stringify(await post("/estimates/backfill", args.flags.has("replace") ? { replace: true } : {}), null, 2));
    return;
  }
  console.log("usage: kennel-estimate history|loo|estimate|backfill (see the header of estimate-cli.ts)");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  estimateCli(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
