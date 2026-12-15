import type { KennelApi } from "@kennel/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function fail(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text: message }], isError: true };
}

async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

/**
 * Register the kennel tools on an MCP server. Descriptions are written for an
 * LLM orchestrator that dispatches coding tasks and then follows events.
 */
export function registerKennelTools(server: McpServer, api: KennelApi): void {
  server.registerTool(
    "create_session",
    {
      title: "Create session",
      description:
        "Create a kennel coding session. Kennel clones repo (or reuses a local checkout), fetches it, and adds a git worktree on a new branch named kennel/<id>. Nothing runs until you send_prompt, unless you pass initialPrompt, which is queued as soon as the session exists. agent is claude, codex, or echo. echo is a local fake that replays the prompt; use it only for demos and tests. permissions.permissionMode and allowedTools/disallowedTools configure Claude. permissions.sandbox (default workspace-write) and approvalPolicy (default never) configure Codex. Returns the session id, branch, worktree path, and state. With initialPrompt it also returns prompt: the send_prompt result, including the automatic time estimate (see send_prompt); if the prompt is rejected the session is still created and promptError says why.",
      inputSchema: z.object({
        repo: z.string().describe("Git URL or absolute path of a local checkout."),
        baseBranch: z.string().describe("Branch to start the worktree from, such as main."),
        agent: z.enum(["claude", "codex", "echo"]).describe("Which coding agent runs in the worktree."),
        model: z.string().optional().describe("Optional model id passed through to the agent. Claude defaults to claude-opus-5-5 with claude-fable-5-2 as fallback."),
        permissions: z
          .object({
            permissionMode: z
              .enum(["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"])
              .optional()
              .describe("Claude permission mode. bypassPermissions skips prompts and can run anything the OS user can."),
            allowedTools: z.array(z.string()).optional().describe("Claude tools to auto-approve. This does not limit the tool set."),
            disallowedTools: z.array(z.string()).optional().describe("Claude tools to deny, including in bypass mode for scoped rules."),
            sandbox: z
              .enum(["read-only", "workspace-write", "danger-full-access"])
              .optional()
              .describe("Codex sandbox. Default workspace-write. danger-full-access disables the sandbox."),
            approvalPolicy: z
              .enum(["untrusted", "on-request", "never"])
              .optional()
              .describe("Codex approval policy. Default never."),
            networkAccess: z.boolean().optional().describe("Codex sandbox network access. Default true for workspace-write."),
          })
          .optional(),
        initialPrompt: z
          .string()
          .min(1)
          .optional()
          .describe("Optional first instruction, queued right after the session is created. Saves a send_prompt call and returns its estimate."),
      }),
    },
    async (args) =>
      run(() =>
        api.createSession({
          repo: args.repo,
          baseBranch: args.baseBranch,
          agent: args.agent,
          ...(args.model ? { model: args.model } : {}),
          ...(args.permissions ? { permissions: args.permissions } : {}),
          ...(args.initialPrompt ? { initialPrompt: args.initialPrompt } : {}),
        }),
      ),
  );

  server.registerTool(
    "list_sessions",
    {
      title: "List sessions",
      description:
        "List kennel sessions that have not been closed. Each entry includes state (idle, running, queued, stopped, or error), queue depth, branch, worktree path, and the native Claude session id or Codex thread id when one exists.",
      inputSchema: z.object({}),
    },
    async () => run(() => api.listSessions()),
  );

  server.registerTool(
    "get_session",
    {
      title: "Get session",
      description:
        "Fetch one session by id, including state, queue depth, branch, worktree path, native session id, model, effectiveModel (the model the agent runs on, after defaults), fallbackModel, permissions, and the last error.",
      inputSchema: z.object({
        sessionId: z.string().describe("Kennel session id returned by create_session."),
      }),
    },
    async ({ sessionId }) => run(() => api.getSession(sessionId)),
  );

  server.registerTool(
    "send_prompt",
    {
      title: "Send prompt",
      description:
        "Send a user prompt to a session. mode=queue appends to the FIFO. If the session is idle and a concurrency slot is free, the turn starts immediately; otherwise the prompt waits and the session state becomes queued. mode=steer injects the text into the in-flight turn (Codex turn/steer, or a Claude priority-now user message) instead of waiting. If nothing is running, steer starts a turn the same way queue does. Stopped and error sessions reject prompts until resume. Every queued or started prompt comes back with a time estimate, so you do not need to call estimate_task first: estimate holds estimateId, p50Minutes, p80Minutes, expectedFinishAt (send time plus p50, ISO; a queued prompt also waits for the ones ahead of it), k (comparable past tasks used), and source (auto, or manual when you passed estimateId or estimate_task already linked one to this session). The estimate is already linked to the prompt, so its real duration is recorded. estimate is null with estimateError when the estimator failed or for a steer into a running turn; the prompt is sent regardless.",
      inputSchema: z.object({
        sessionId: z.string(),
        text: z.string().describe("The instruction to give the coding agent."),
        mode: z.enum(["queue", "steer"]).describe("queue waits its turn; steer redirects the active turn."),
        estimateId: z
          .string()
          .optional()
          .describe("Optional estimateId from estimate_task. Links that estimate to this prompt and returns it instead of making a new one. Not needed: an estimate is made automatically."),
      }),
    },
    async ({ sessionId, text, mode, estimateId }) =>
      run(() => api.sendPrompt(sessionId, { text, mode, ...(estimateId ? { estimateId } : {}) })),
  );

  server.registerTool(
    "get_events",
    {
      title: "Get events",
      description:
        "Read the normalized event log for a session after a cursor. Pass the previous response's cursor, or 0 to start from the beginning. Events are message_delta, tool_call, tool_result, turn_completed (includes status and token usage), error, status, and attention. The raw agent payload is omitted unless includeRaw is true. types filters to those event types, and the returned cursor is the last event actually returned so a filtered view does not reread the same page. limit defaults to 200 and cannot exceed 500. Set waitMs to long-poll until a matching event arrives or the wait expires (maximum 60000).",
      inputSchema: z.object({
        sessionId: z.string(),
        after: z.number().int().nonnegative().optional().describe("Return events with id greater than this cursor."),
        waitMs: z
          .number()
          .int()
          .nonnegative()
          .max(60_000)
          .optional()
          .describe("Long-poll up to this many milliseconds when no matching event is waiting."),
        includeRaw: z.boolean().optional().describe("Include the raw agent payload. Defaults to false."),
        types: z
          .array(
            z.enum([
              "message_delta",
              "tool_call",
              "tool_result",
              "turn_completed",
              "error",
              "status",
              "attention",
            ]),
          )
          .optional()
          .describe("Return only these event types."),
        limit: z.number().int().positive().max(500).optional().describe("Maximum events to return. Defaults to 200."),
      }),
    },
    async ({ sessionId, after, waitMs, includeRaw, types, limit }) =>
      run(() =>
        api.getEvents(sessionId, {
          ...(after !== undefined ? { after } : {}),
          ...(waitMs !== undefined ? { waitMs } : {}),
          ...(includeRaw !== undefined ? { includeRaw } : {}),
          ...(types !== undefined ? { types } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      ),
  );

  server.registerTool(
    "interrupt",
    {
      title: "Interrupt turn",
      description:
        "Interrupt the in-flight turn and keep every queued prompt. The current turn ends with status interrupted, then the next queued prompt starts when a concurrency slot is free. No-op when the session is idle.",
      inputSchema: z.object({ sessionId: z.string() }),
    },
    async ({ sessionId }) => run(() => api.interrupt(sessionId)),
  );

  server.registerTool(
    "stop",
    {
      title: "Stop session",
      description:
        "Interrupt the in-flight turn, cancel every queued prompt, and mark the session stopped. Further send_prompt calls fail until resume.",
      inputSchema: z.object({ sessionId: z.string() }),
    },
    async ({ sessionId }) => run(() => api.stop(sessionId)),
  );

  server.registerTool(
    "resume",
    {
      title: "Resume session",
      description:
        "Restart the agent worker on the same native Claude session id or Codex thread id. Use this after a server restart or a process crash left the session in error, or to reopen a stopped session. Queued prompts start when a concurrency slot is free. A session that is already running is left alone.",
      inputSchema: z.object({ sessionId: z.string() }),
    },
    async ({ sessionId }) => run(() => api.resume(sessionId)),
  );

  server.registerTool(
    "finish_session",
    {
      title: "Finish session",
      description:
        "Commit the worktree, push the kennel/<id> branch, and open a GitHub pull request with the gh CLI when openPr is true (the default). The session must not be running or queued. If gh is missing, the commit and push still succeed and prError explains why there is no URL. Returns committed, commit sha, branch, pushed, prUrl, and prError.",
      inputSchema: z.object({
        sessionId: z.string(),
        commitMessage: z.string().describe("Git commit message and, when a PR is opened, the PR title."),
        openPr: z.boolean().optional().describe("Open a pull request. Defaults to true."),
      }),
    },
    async ({ sessionId, commitMessage, openPr }) =>
      run(() =>
        api.finishSession(sessionId, {
          commitMessage,
          ...(openPr !== undefined ? { openPr } : {}),
        }),
      ),
  );

  server.registerTool(
    "close_session",
    {
      title: "Close session",
      description:
        "Stop the session if it is running, cancel queued prompts, and remove it from the active list. cleanup defaults to true and deletes the git worktree Kennel created. The shared repo cache is kept. Pass cleanup=false to leave the worktree on disk.",
      inputSchema: z.object({
        sessionId: z.string(),
        cleanup: z.boolean().optional().describe("Delete the worktree. Defaults to true."),
      }),
    },
    async ({ sessionId, cleanup }) =>
      run(() => api.closeSession(sessionId, cleanup === undefined ? {} : { cleanup })),
  );

  server.registerTool(
    "list_flags",
    {
      title: "List attention flags",
      description:
        "List attention flags raised when triage decided a person should look. unacknowledgedOnly defaults to true. minSeverity is info, warn, or urgent. Filter to one session with sessionId.",
      inputSchema: z.object({
        sessionId: z.string().optional(),
        unacknowledgedOnly: z.boolean().optional().describe("Only flags that have not been acknowledged. Defaults to true."),
        minSeverity: z.enum(["info", "warn", "urgent"]).optional(),
      }),
    },
    async ({ sessionId, unacknowledgedOnly, minSeverity }) =>
      run(() =>
        api.listFlags({
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(unacknowledgedOnly !== undefined ? { unacknowledgedOnly } : {}),
          ...(minSeverity !== undefined ? { minSeverity } : {}),
        }),
      ),
  );

  server.registerTool(
    "ack_flag",
    {
      title: "Acknowledge flag",
      description: "Mark an attention flag as acknowledged so it drops out of the default flag list and the digest.",
      inputSchema: z.object({ id: z.string().describe("Flag id.") }),
    },
    async ({ id }) => run(() => api.ackFlag(id)),
  );

  server.registerTool(
    "get_summaries",
    {
      title: "Get batch summaries",
      description:
        "Read triage batch summaries for a session, newest first. Each summary covers the turns since the previous triage and records fromPromptId and toPromptId.",
      inputSchema: z.object({
        sessionId: z.string(),
        limit: z.number().int().positive().max(100).optional().describe("How many summaries to return. Defaults to 20."),
      }),
    },
    async ({ sessionId, limit }) =>
      run(() => api.getSummaries(sessionId, limit === undefined ? {} : { limit })),
  );

  server.registerTool(
    "digest",
    {
      title: "Session digest",
      description:
        "One row per live session: id, repo, agent, state, the rolling session summary, the count of open flags, and the highest open severity. Sorted urgent, warn, info, then none, and by open flag count within a severity.",
      inputSchema: z.object({}),
    },
    async () => run(() => api.digest()),
  );

  server.registerTool(
    "estimate_task",
    {
      title: "Estimate task time",
      description:
        "Estimate how long a coding-agent task will take, without sending it. send_prompt and create_session with initialPrompt already return an estimate automatically, so call this only to size a task you have not decided to send, or to pass a custom k. Estimates are made from Kennel's own history. Deterministic: no model call, and the same brief, repo, agent and history always give the same answer. Scores the brief with fixed features (item count, screens and files named, rebuild/redesign vs fix/remove verbs, UI vs backend, tests and e2e), finds the k most similar past prompts with BM25 text similarity plus weighted feature distance, and blends their real active durations (running to turn_completed, idle gaps removed, interrupted and errored turns excluded) with a fit on complexity. Returns p50Minutes, p80Minutes, a complexity score with the terms that drove it, and the matched past sessions as evidence. Every estimate is logged (brief hash and a redacted 80-character label only) and returns an estimateId; pass it to send_prompt (which then uses it instead of making its own), or link it with sessionId/promptId here or with link_estimate, so the real duration is tracked against it.",
      inputSchema: z.object({
        brief: z.string().min(1).describe("The task brief you are about to send to the agent."),
        repo: z.string().optional().describe("Repo URL or org/name. Past sessions on the same repo count more."),
        agent: z.enum(["claude", "codex", "echo"]).optional().describe("Agent that will run it. Same-agent history counts more."),
        k: z.number().int().positive().max(25).optional().describe("Neighbours to use. Defaults to the calibrated value."),
        sessionId: z.string().optional().describe("Link the logged estimate to this session now."),
        promptId: z
          .string()
          .optional()
          .describe("Link to this prompt in sessionId. Without it, the next prompt sent to the session is used."),
      }),
    },
    async ({ brief, repo, agent, k, sessionId, promptId }) =>
      run(() =>
        api.estimateTask({
          brief,
          ...(repo ? { repo } : {}),
          ...(agent ? { agent } : {}),
          ...(k !== undefined ? { k } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(promptId ? { promptId } : {}),
        }),
      ),
  );

  server.registerTool(
    "link_estimate",
    {
      title: "Link estimate",
      description:
        "Manually link a logged estimate (estimateId from estimate_task) to the session and prompt it was for, so its real active duration and error are recorded once the turn completes. Estimates that send_prompt and create_session return are already linked; this is only for estimate_task results. Without promptId, the next prompt sent to that session after the estimate was made is used. Unknown estimate, session or prompt ids fail with not found.",
      inputSchema: z.object({
        estimateId: z.string(),
        sessionId: z.string(),
        promptId: z.string().optional(),
      }),
    },
    async ({ estimateId, sessionId, promptId }) =>
      run(() => api.linkEstimate(estimateId, { sessionId, ...(promptId ? { promptId } : {}) })),
  );

  server.registerTool(
    "estimate_accuracy",
    {
      title: "Estimate accuracy",
      description:
        "Read the estimate log, newest first, with each estimate's p50/p80, comparables, linked prompt, and actual duration and error once known. source=live is estimates Kennel returned; source=backfill is history replayed so each task is estimated only from tasks that had finished before it started. summary gives, per source, count, withActual, median and mean absolute error in minutes, mean error (positive means tasks took longer than p50), p80 coverage, and the median actual/p50 ratio, over the whole filtered set.",
      inputSchema: z.object({
        source: z.enum(["live", "backfill", "all"]).optional().describe("Defaults to all."),
        repo: z.string().optional(),
        agent: z.string().optional(),
        limit: z.number().int().positive().max(2000).optional().describe("Rows returned. Defaults to 200. Summary ignores it."),
        linked: z.boolean().optional().describe("true: only estimates linked to a session; false: only unlinked."),
      }),
    },
    async ({ source, repo, agent, limit, linked }) =>
      run(() =>
        api.estimateAccuracy({
          ...(source ? { source } : {}),
          ...(repo ? { repo } : {}),
          ...(agent ? { agent } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(linked !== undefined ? { linked } : {}),
        }),
      ),
  );

  server.registerTool(
    "task_history",
    {
      title: "Task history",
      description:
        "List the completed task samples the estimator learns from: one row per prompt with its brief, real active minutes, wall minutes, idle minutes removed, turns, output tokens, cost, files changed, approximate diff lines, and whether it ran e2e or touched UI. Also lists excluded turns and why (interrupted, errored, too short, no text).",
      inputSchema: z.object({
        repo: z.string().optional(),
        agent: z.enum(["claude", "codex", "echo"]).optional(),
        limit: z.number().int().positive().max(1000).optional().describe("Most recent N samples."),
      }),
    },
    async ({ repo, agent, limit }) =>
      run(() =>
        api.taskHistory({
          ...(repo ? { repo } : {}),
          ...(agent ? { agent } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      ),
  );
}
