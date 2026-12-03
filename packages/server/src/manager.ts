import {
  backfillEstimates,
  briefHash,
  briefLabel,
  buildTaskSamples,
  estimateComparables,
  estimateError,
  estimateStats,
  normalizeRepo,
  TaskEstimator,
  type EstimateAccuracy,
  type EstimateBackfillResult,
  type EstimateQuery,
  type EstimateRecord,
  type EstimateTaskInput,
  type LinkEstimateInput,
  type LoggedTaskEstimate,
  type TaskEstimate,
  type TaskHistory,
  type TaskSample,
  type TaskHistoryQuery,
  branchName,
  createId,
  planAfterTurn,
  planBootRecovery,
  planPrompt,
  type AttentionSeverity,
  type CreateSessionInput,
  type DigestEntry,
  type EventPage,
  type EventQuery,
  type FinishInput,
  type FinishResult,
  type FlagView,
  type KennelApi,
  type KennelEvent,
  type PromptResult,
  type SendPromptInput,
  type SessionState,
  type SessionView,
  type SummaryView,
} from "@kennel/core";
import type { AgentEvent, RunningAgent } from "./adapters/types.js";
import { Actor } from "./actor.js";
import { EventBus } from "./bus.js";
import type { KennelConfig } from "./config.js";
import { KennelDb, type EstimateActual, type EstimateInsert, type PromptRow, type SessionRow } from "./db.js";
import { KennelError } from "./errors.js";
import type { AgentConnection, SandboxBackend } from "./sandbox/index.js";
import { finalAssistantText, heuristicHit, terminalTurn } from "./triage/heuristic.js";
import { AttentionService } from "./triage/service.js";
import { XaiClient } from "./triage/xai.js";

interface LiveSession {
  agent: RunningAgent;
  conn: AgentConnection;
  turnActive: boolean;
  provisioning: boolean;
  currentPromptId: string | null;
  stopRequested: boolean;
  interruptRequested: boolean;
  pendingSteers: string[];
  exited: boolean;
}

export class SessionManager implements KennelApi {
  private readonly actor = new Actor();
  private readonly bus = new EventBus();
  private readonly live = new Map<string, LiveSession>();

  private readonly idleTimers = new Map<string, NodeJS.Timeout>();
  /** When each kept sandbox went idle, for the busy hard limit. */
  private readonly idleSince = new Map<string, number>();
  private readonly releasing = new Map<string, Promise<void>>();
  private readonly triageTail = new Map<string, Promise<void>>();
  private readonly attention: AttentionService | null;
  private historyCache: HistoryCache | null = null;
  private backfillTimer: NodeJS.Timeout | null = null;
  private backfillTail: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly db: KennelDb,
    private readonly backend: SandboxBackend,
    private readonly config: KennelConfig,
  ) {
    this.attention =
      config.xaiApiKey && config.triageMode !== "off"
        ? new AttentionService(
            db,
            new XaiClient({
              apiKey: config.xaiApiKey,
              model: config.triageModel,
              ...(config.xaiEndpoint ? { endpoint: config.xaiEndpoint } : {}),
            }),
            (sessionId, type, data) => this.record(sessionId, type, data, undefined),
            config.attentionWebhook,
          )
        : null;
  }

  recover(): void {
    for (const session of this.db.listActive()) {
      const plan = planBootRecovery(session.state);
      if (!plan.requeueRunningPrompt) continue;
      this.db.requeueRunning(session.id);
      this.db.setState(session.id, plan.state, plan.error);
      this.record(session.id, "status", { state: plan.state, detail: plan.error }, undefined);
    }
    const queued = this.db.listActive().filter((session) => session.state === "queued");
    if (queued.length === 0) return;
    void this.actor.run(async () => {
      await this.pumpMany(queued.map((session) => session.id));
    });
  }

  /** Backfill the estimate log in the background after boot. Samples that already have a backfill row are skipped. */
  scheduleEstimateBackfill(): void {
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null;
      this.backfillEstimates().then(
        (result) => {
          if (result.written > 0) console.log(`[kennel] estimate backfill: ${result.written} written, ${result.skipped} skipped, ${result.total} total`);
        },
        (err: unknown) => {
          if (!this.closed) console.warn(`[kennel] estimate backfill failed: ${err instanceof Error ? err.message : String(err)}`);
        },
      );
    }, 0);
    this.backfillTimer.unref?.();
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.backfillTimer) clearTimeout(this.backfillTimer);
    this.backfillTimer = null;
    await this.backfillTail.catch(() => undefined);
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    const agents = [...this.live.values()];
    this.live.clear();
    await Promise.all([
      ...agents.map((entry) => this.releaseLive(entry)),
      ...[...this.releasing.values()].map((pending) => pending.catch(() => undefined)),
    ]);
  }

  createSession(input: CreateSessionInput): Promise<SessionView> {
    return this.actor.run(async () => {
      if (input.agent !== "claude" && input.agent !== "codex" && input.agent !== "echo") {
        throw new KennelError(400, `unknown agent: ${input.agent}`);
      }
      const id = createId();
      const branch = branchName(id);
      const prepared = await this.backend.provision({
        sessionId: id,
        repo: input.repo,
        baseBranch: input.baseBranch,
        branch,
      });
      const now = new Date().toISOString();
      const row: SessionRow = {
        id,
        agent: input.agent,
        repo: input.repo,
        baseBranch: input.baseBranch,
        branch,
        worktreePath: prepared.worktreePath,
        sourcePath: prepared.sourcePath,
        backend: this.backend.kind,
        sandboxId: prepared.sandboxId,
        volumeName: prepared.volumeName,
        state: "idle",
        nativeSessionId: null,
        model: input.model ?? null,
        permissions: input.permissions ?? {},
        error: null,
        sessionSummary: null,
        triageEventCursor: 0,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      try {
        this.db.insertSession(row);
      } catch (err) {
        await this.backend.destroy(row, true).catch(() => undefined);
        throw err;
      }
      this.record(id, "status", { state: "idle", queueDepth: 0 }, undefined);
      return this.view(row);
    });
  }

  listSessions(): Promise<SessionView[]> {
    return Promise.resolve(this.db.listSessions().map((row) => this.view(row)));
  }

  getSession(id: string): Promise<SessionView> {
    return Promise.resolve(this.view(this.require(id)));
  }

  sendPrompt(id: string, input: SendPromptInput): Promise<PromptResult> {
    return this.actor.run(async () => {
      const session = this.require(id);
      if (input.estimateId) this.requireLiveEstimate(input.estimateId);
      const live = this.live.get(id);
      this.cancelIdleRelease(id);
      const plan = planPrompt({
        state: session.state,
        mode: input.mode,
        turnActive: Boolean(live?.turnActive),
        runningSessions: this.db.countRunning(),
        maxConcurrent: this.config.maxConcurrent,
      });
      if (plan.type === "reject") throw new KennelError(409, plan.message);
      if (plan.type === "steer") {
        if (!live || live.stopRequested) throw new KennelError(409, "no active turn to steer");
        const prompt = this.insertPrompt(id, input.text, "steer", "done");
        // A steer joins the running task, so the estimate is measured against that task.
        if (input.estimateId) this.db.linkEstimate(input.estimateId, id, live.currentPromptId ?? prompt.id);
        if (live.provisioning) live.pendingSteers.push(input.text);
        else await live.agent.steer(input.text);
        this.record(id, "status", { state: "running", queueDepth: this.db.queueDepth(id), steer: input.text, promptId: prompt.id }, undefined);
        return {
          promptId: prompt.id,
          delivery: "steered",
          state: "running",
          queueDepth: this.db.queueDepth(id),
        };
      }
      const prompt = this.insertPrompt(id, input.text, input.mode, "queued");
      if (input.estimateId) this.db.linkEstimate(input.estimateId, id, prompt.id);
      if (plan.type === "enqueue") {
        if (session.state !== plan.state) this.db.setState(id, plan.state, null);
        this.record(id, "status", { state: plan.state, queueDepth: this.db.queueDepth(id), promptId: prompt.id }, undefined);
        return {
          promptId: prompt.id,
          delivery: "queued",
          state: plan.state,
          queueDepth: this.db.queueDepth(id),
        };
      }
      await this.pumpMany([id]);
      const updated = this.require(id);
      return {
        promptId: prompt.id,
        delivery: updated.state === "running" ? "started" : "queued",
        state: updated.state,
        queueDepth: this.db.queueDepth(id),
      };
    });
  }

  getEvents(id: string, opts: EventQuery): Promise<EventPage> {
    this.require(id);
    return this.readEvents(id, opts);
  }

  async *streamEvents(id: string, opts: EventQuery, signal: AbortSignal): AsyncGenerator<KennelEvent> {
    this.require(id);
    let cursor = opts.after ?? 0;
    const query = eventReadOptions(opts);
    while (!signal.aborted) {
      const events = this.db.eventsAfter(id, cursor, query.limit, query);
      if (events.length > 0) {
        for (const event of events) {
          cursor = event.id;
          yield event;
        }
        continue;
      }
      await this.bus.wait(id, cursor, 15_000, signal);
    }
  }

  listFlags(opts: { sessionId?: string; unacknowledgedOnly?: boolean; minSeverity?: AttentionSeverity }): Promise<FlagView[]> {
    if (opts.sessionId) this.require(opts.sessionId);
    return Promise.resolve(this.db.listFlags({ ...opts, unacknowledgedOnly: opts.unacknowledgedOnly !== false }));
  }

  ackFlag(id: string): Promise<FlagView> {
    const flag = this.db.ackFlag(id);
    if (!flag) throw new KennelError(404, `flag not found: ${id}`);
    return Promise.resolve(flag);
  }

  getSummaries(sessionId: string, opts?: { limit?: number }): Promise<SummaryView[]> {
    this.require(sessionId);
    const limit = Math.min(100, Math.max(1, opts?.limit ?? 20));
    return Promise.resolve(this.db.listSummaries(sessionId, limit));
  }

  /** Completed task samples from every session, open or closed. Rebuilt only when new events arrive. */
  private history(): HistoryCache {
    const key = this.db.maxEventId();
    if (this.historyCache?.key === key) return this.historyCache;
    const history: TaskHistory = { samples: [], excluded: [] };
    const opts = this.config.estimateMinActiveMinutes === undefined ? {} : { minActiveMinutes: this.config.estimateMinActiveMinutes };
    for (const source of this.db.historySource()) {
      const built = buildTaskSamples(source.session, source.prompts, source.events, opts);
      history.samples.push(...built.samples);
      history.excluded.push(...built.excluded);
    }
    history.samples.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.promptId < b.promptId ? -1 : 1));
    const samplesByPrompt = new Map(history.samples.map((sample) => [sample.promptId, sample]));
    const excludedByPrompt = new Map<string, string>();
    for (const turn of history.excluded) if (turn.promptId) excludedByPrompt.set(turn.promptId, turn.reason);
    this.historyCache = { key, history, estimator: new TaskEstimator(history.samples), samplesByPrompt, excludedByPrompt };
    this.reconcileEstimates(this.historyCache);
    return this.historyCache;
  }

  taskHistory(query: TaskHistoryQuery = {}): Promise<TaskHistory> {
    const { history } = this.history();
    const repo = normalizeRepo(query.repo ?? null);
    let samples = history.samples.filter((s) => (!repo || s.repo === repo) && (!query.agent || s.agent === query.agent));
    if (query.limit !== undefined) samples = samples.slice(-query.limit);
    return Promise.resolve({ samples, excluded: history.excluded });
  }

  /** Estimate a brief and log it. Every estimate returned gets a row in the estimate log. */
  estimateTask(input: EstimateTaskInput): Promise<LoggedTaskEstimate> {
    if (!input.brief || !input.brief.trim()) throw new KennelError(400, "brief is required");
    if (input.promptId && !input.sessionId) throw new KennelError(400, "promptId needs sessionId");
    if (input.sessionId) this.requireLinkTarget(input.sessionId, input.promptId);
    const estimate = this.history().estimator.estimate({
      brief: input.brief,
      ...(input.repo !== undefined ? { repo: input.repo } : {}),
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.k !== undefined ? { k: input.k } : {}),
    });
    const now = new Date().toISOString();
    const row: EstimateInsert = {
      ...estimateRow(`est_${createId()}`, now, "live", input.brief, normalizeRepo(input.repo ?? null), input.agent ?? null, estimate),
      sessionId: input.sessionId ?? null,
      promptId: input.promptId ?? null,
      linkedAt: input.sessionId ? now : null,
    };
    this.db.insertEstimate(row);
    return Promise.resolve({ estimateId: row.id, ...estimate });
  }

  /** Link a live estimate to a session, and to a prompt or else the next prompt sent after the estimate. */
  linkEstimate(id: string, input: LinkEstimateInput): Promise<EstimateRecord> {
    this.requireLiveEstimate(id);
    this.requireLinkTarget(input.sessionId, input.promptId);
    this.db.linkEstimate(id, input.sessionId, input.promptId ?? null);
    this.reconcileEstimates(this.history());
    return Promise.resolve(this.db.getEstimate(id) as EstimateRecord);
  }

  estimateAccuracy(query: EstimateQuery = {}): Promise<EstimateAccuracy> {
    this.reconcileEstimates(this.history());
    const limit = Math.min(2000, Math.max(1, Math.floor(query.limit ?? 200)));
    const repo = normalizeRepo(query.repo ?? null);
    const rows = this.db.listEstimates({
      ...(query.source && query.source !== "all" ? { source: query.source } : {}),
      ...(repo ? { repo } : {}),
      ...(query.agent ? { agent: query.agent } : {}),
      ...(query.linked !== undefined ? { linked: query.linked } : {}),
    });
    return Promise.resolve({
      rows: rows.slice(0, limit),
      summary: {
        live: estimateStats(rows.filter((row) => row.source === "live")),
        backfill: estimateStats(rows.filter((row) => row.source === "backfill")),
        all: estimateStats(rows),
      },
    });
  }

  /**
   * Time-respecting backfill: each completed sample is estimated from only the
   * samples that finished strictly before it started, and stored with its actual. One row
   * per prompt; without replace, prompts that already have a row are skipped.
   * Live rows are never touched. Runs are serialized and yield between samples.
   */
  backfillEstimates(opts: { replace?: boolean } = {}): Promise<EstimateBackfillResult> {
    const run = this.backfillTail.catch(() => undefined).then(() => this.runBackfill(Boolean(opts.replace)));
    this.backfillTail = run;
    return run;
  }

  private async runBackfill(replace: boolean): Promise<EstimateBackfillResult> {
    const { history } = this.history();
    const existing = replace ? new Set<string>() : this.db.backfillPromptIds();
    const usable = history.samples.filter((sample) => sample.activeMinutes > 0);
    const targets = usable.filter((sample) => !existing.has(sample.promptId));
    let written = 0;
    let skipped = 0;
    for (const target of targets) {
      if (this.closed) break;
      const report = backfillEstimates(usable, {}, { include: (sample) => sample.promptId === target.promptId });
      skipped += report.skipped;
      for (const row of report.rows) {
        this.db.upsertBackfillEstimate(backfillRow(row.sample, row.estimate));
        written += 1;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { written, unchanged: usable.length - targets.length, skipped, total: this.closed ? written : this.db.countEstimates("backfill") };
  }

  /**
   * Fill in actuals for linked live estimates from the current history.
   * Idempotent: a row is written only when what it should hold changed.
   */
  private reconcileEstimates(cache: HistoryCache): void {
    for (const row of this.db.linkedLiveEstimates()) {
      let promptId = row.promptId;
      if (!promptId && row.sessionId) {
        promptId = this.db.nextPromptSince(row.sessionId, row.createdAt);
        if (!promptId) continue;
        this.db.setEstimatePrompt(row.id, promptId);
      }
      if (!promptId) continue;
      const next = this.actualFor(row, promptId, cache);
      if (!sameActual(row, next)) this.db.setEstimateActual(row.id, next);
    }
  }

  private actualFor(row: EstimateRecord, promptId: string, cache: HistoryCache): EstimateActual {
    const pending: EstimateActual = {
      actualActiveMinutes: null, actualWallMinutes: null, actualStatus: null, actualAt: null, errorMinutes: null, absErrorMinutes: null, withinP80: null,
    };
    const sample = cache.samplesByPrompt.get(promptId);
    if (sample) {
      const err = estimateError(row.p50Minutes, row.p80Minutes, sample.activeMinutes);
      return {
        actualActiveMinutes: sample.activeMinutes,
        actualWallMinutes: sample.wallMinutes,
        actualStatus: "completed",
        actualAt: sample.finishedAt,
        ...err,
      };
    }
    let reason = cache.excludedByPrompt.get(promptId);
    if (!reason && this.db.getPrompt(promptId)?.status === "cancelled") reason = "cancelled";
    if (!reason) return pending;
    const status = `excluded:${reason}` as const;
    return { ...pending, actualStatus: status, actualAt: row.actualStatus === status ? row.actualAt : new Date().toISOString() };
  }

  private requireLiveEstimate(id: string): EstimateRecord {
    const row = this.db.getEstimate(id);
    if (!row) throw new KennelError(404, `estimate not found: ${id}`);
    if (row.source !== "live") throw new KennelError(409, "backfill estimates are already linked to their sample");
    return row;
  }

  private requireLinkTarget(sessionId: string, promptId: string | undefined): void {
    if (!this.db.getSession(sessionId)) throw new KennelError(404, `session not found: ${sessionId}`);
    if (promptId) {
      const prompt = this.db.getPrompt(promptId);
      if (!prompt || prompt.sessionId !== sessionId) throw new KennelError(404, `prompt not found in session ${sessionId}: ${promptId}`);
    }
  }

  digest(): Promise<DigestEntry[]> {
    const rank = (severity: DigestEntry["highestSeverity"]) =>
      severity === "urgent" ? 3 : severity === "warn" ? 2 : severity === "info" ? 1 : 0;
    const entries = this.db.listSessions().map((row) => ({
      id: row.id,
      repo: row.repo,
      agent: row.agent,
      state: row.state,
      sessionSummary: row.sessionSummary,
      openFlags: this.db.countOpenFlags(row.id),
      highestSeverity: this.db.highestOpenSeverity(row.id),
    }));
    entries.sort((a, b) => rank(b.highestSeverity) - rank(a.highestSeverity) || b.openFlags - a.openFlags);
    return Promise.resolve(entries);
  }

  interrupt(id: string): Promise<SessionView> {
    return this.actor.run(async () => {
      const session = this.require(id);
      const live = this.live.get(id);
      if (live?.turnActive) {
        if (live.provisioning) live.interruptRequested = true;
        else await live.agent.interrupt();
      }
      return this.view(this.require(session.id));
    });
  }

  stop(id: string): Promise<SessionView> {
    return this.actor.run(async () => {
      this.require(id);
      this.cancelIdleRelease(id);
      this.db.cancelQueued(id);
      const live = this.live.get(id);
      if (live) {
        live.stopRequested = true;
        if (live.turnActive && !live.provisioning) {
          await live.agent.interrupt().catch(() => undefined);
        }
      }
      this.db.finishRunning(id, "interrupted");
      await this.release(id, "stopped", null);
      void this.pumpMany([]);
      return this.view(this.require(id));
    });
  }

  resume(id: string): Promise<SessionView> {
    return this.actor.run(async () => {
      this.cancelIdleRelease(id);
      const session = this.require(id);
      const live = this.live.get(id);
      if (live && !live.exited && live.turnActive && !live.stopRequested) return this.view(session);
      if (live) {
        this.live.delete(id);
        this.db.setSandboxId(id, null);
        this.trackRelease(id, this.releaseLive(live));
      }
      if (session.state !== "stopped") this.db.requeueRunning(id);
      const queued = this.db.queueDepth(id);
      const next: SessionState = queued > 0 ? "queued" : "idle";
      this.db.setState(id, next, null);
      this.record(id, "status", { state: next, queueDepth: queued, detail: "resumed" }, undefined);
      await this.pumpMany([id]);
      return this.view(this.require(id));
    });
  }

  finishSession(id: string, input: FinishInput): Promise<FinishResult> {
    return this.actor.run(async () => {
      const session = this.require(id);
      if (session.state === "running" || session.state === "queued") {
        throw new KennelError(409, "session still has work in progress; wait, interrupt, or stop before finish");
      }
      this.cancelIdleRelease(id);
      const live = this.live.get(id);
      if (live) await this.release(id, session.state, session.error);
      await this.waitReleasing(id);
      const events = this.db.eventsAfter(id, 0, 2000, { includeRaw: false }).map((event) => ({
        type: event.type,
        data: event.data,
      }));
      const result = await this.backend.finish(this.require(id), {
        commitMessage: input.commitMessage,
        openPr: input.openPr !== false,
        events,
      });
      this.record(id, "status", { state: session.state, finish: result }, undefined);
      return { ...result, branch: session.branch };
    });
  }

  closeSession(id: string, opts?: { cleanup?: boolean }): Promise<{ deleted: true; cleanup: boolean }> {
    return this.actor.run(async () => {
      const session = this.require(id);
      const cleanup = opts?.cleanup !== false;
      this.cancelIdleRelease(id);
      this.db.cancelQueued(id);
      const live = this.live.get(id);
      if (live) {
        live.stopRequested = true;
        this.live.delete(id);
        this.db.setSandboxId(id, null);
        this.trackRelease(id, this.releaseLive(live));
      }
      await this.waitReleasing(id);
      this.db.requeueRunning(id);
      this.db.cancelQueued(id);
      this.db.markDeleted(id);
      await this.backend.destroy(session, cleanup).catch(() => undefined);
      void this.pumpMany([]);
      return { deleted: true, cleanup };
    });
  }

  private async readEvents(id: string, opts: EventQuery): Promise<EventPage> {
    const after = opts.after ?? 0;
    const query = eventReadOptions(opts);
    const deadline = Date.now() + Math.min(Math.max(opts.waitMs ?? 0, 0), 60_000);
    let events = this.db.eventsAfter(id, after, query.limit, query);
    while (events.length === 0 && Date.now() < deadline) {
      await this.bus.wait(id, after, Math.max(1, deadline - Date.now()));
      events = this.db.eventsAfter(id, after, query.limit, query);
    }
    return { events, cursor: events.at(-1)?.id ?? after };
  }

  private require(id: string): SessionRow {
    const session = this.db.getSession(id);
    if (!session || session.deletedAt) throw new KennelError(404, `session not found: ${id}`);
    return session;
  }

  private view(row: SessionRow): SessionView {
    return {
      id: row.id,
      agent: row.agent,
      repo: row.repo,
      baseBranch: row.baseBranch,
      branch: row.branch,
      worktreePath: row.worktreePath,
      state: row.state,
      queueDepth: this.db.queueDepth(row.id),
      nativeSessionId: row.nativeSessionId,
      model: row.model,
      permissions: row.permissions,
      error: row.error,
      backend: row.backend,
      sandboxId: row.sandboxId,
      sessionSummary: row.sessionSummary,
      lastBatchSummary: this.db.latestSummary(row.id),
      openFlags: this.db.countOpenFlags(row.id),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private insertPrompt(sessionId: string, text: string, mode: PromptRow["mode"], status: PromptRow["status"]): PromptRow {
    const prompt: PromptRow = {
      id: createId(),
      sessionId,
      text,
      mode,
      status,
      position: this.db.nextPosition(sessionId),
    };
    this.db.insertPrompt(prompt);
    return prompt;
  }

  private record(sessionId: string, type: KennelEvent["type"], data: Record<string, unknown>, raw: unknown): void {
    const event = this.db.appendEvent({ sessionId, type, data, raw });
    this.bus.publish(event);
  }

  private async pumpMany(sessionIds: string[]): Promise<void> {
    const jobs: Array<() => Promise<void>> = [];
    for (const sessionId of sessionIds) {
      const job = this.preparePump(sessionId);
      if (job) jobs.push(job);
    }
    const waiting = this.db.listActive().filter((session) => session.state === "queued").map((session) => session.id);
    for (const sessionId of waiting) {
      if (sessionIds.includes(sessionId)) continue;
      const job = this.preparePump(sessionId);
      if (job) jobs.push(job);
    }
    for (const job of jobs) await job();
  }

  /** Mark the next prompt running and return the deliver call, or null when nothing should start. */
  private preparePump(sessionId: string): (() => Promise<void>) | null {
    const session = this.db.getSession(sessionId);
    if (!session || session.deletedAt) return null;
    if (session.state === "stopped" || session.state === "error") return null;
    const live = this.live.get(sessionId);
    if (live?.turnActive || live?.stopRequested) return null;
    const next = this.db.nextQueuedPrompt(sessionId);
    if (!next) {
      if (session.state !== "idle") {
        this.db.setState(sessionId, "idle", null);
        this.record(sessionId, "status", { state: "idle", queueDepth: 0 }, undefined);
      }
      return null;
    }
    const running = this.db.countRunning();
    const holdsSlot = session.state === "running";
    const others = holdsSlot ? Math.max(0, running - 1) : running;
    if (others >= this.config.maxConcurrent) {
      if (session.state !== "queued") {
        this.db.setState(sessionId, "queued", null);
        this.record(sessionId, "status", { state: "queued", queueDepth: this.db.queueDepth(sessionId) }, undefined);
      }
      return null;
    }
    this.db.markPromptRunning(next.id);
    if (session.state !== "running") {
      this.db.setState(sessionId, "running", null);
      this.record(sessionId, "status", { state: "running", queueDepth: this.db.queueDepth(sessionId), promptId: next.id }, undefined);
    }
    return async () => {
      await this.deliver(sessionId, next.id, next.text);
    };
  }

  private async deliver(sessionId: string, promptId: string, text: string): Promise<void> {
    const session = this.require(sessionId);
    let live = this.live.get(sessionId);
    if (!live || live.exited) {
      const placeholder: LiveSession = {
        agent: {
          nativeId: session.nativeSessionId,
          deliver: async () => undefined,
          steer: async () => undefined,
          interrupt: async () => undefined,
          close: async () => undefined,
        },
        conn: { sandboxId: null, startAgent: async () => placeholder.agent, release: async () => undefined },
        turnActive: true,
        provisioning: true,
        currentPromptId: promptId,
        stopRequested: false,
        interruptRequested: false,
        pendingSteers: [],
        exited: false,
      };
      this.live.set(sessionId, placeholder);
      try {
        await this.waitReleasing(sessionId);
        if (this.live.get(sessionId) !== placeholder || placeholder.stopRequested) return;
        const conn = await this.backend.acquire(session);
        placeholder.conn = conn;
        if (this.live.get(sessionId) !== placeholder || placeholder.stopRequested) {
          await conn.release().catch(() => undefined);
          return;
        }
        if (conn.sandboxId) this.db.setSandboxId(sessionId, conn.sandboxId);
        const agent = await conn.startAgent({
          kind: session.agent,
          cwd: session.worktreePath,
          nativeId: session.nativeSessionId,
          ...(session.model ? { model: session.model } : {}),
          permissions: session.permissions,
          onEvent: (event) => {
            this.actor.run(() => this.onAgentEvent(sessionId, event, placeholder)).catch(() => undefined);
          },
          onNativeId: (nativeId) => {
            this.actor.run(() => {
              this.db.setNativeSessionId(sessionId, nativeId);
            }).catch(() => undefined);
          },
        });
        placeholder.agent = agent;
        placeholder.provisioning = false;
        live = placeholder;
        if (this.live.get(sessionId) !== live || live.stopRequested) {
          await this.releaseLive(live);
          return;
        }
        if (live.interruptRequested) {
          live.interruptRequested = false;
          this.onAgentEvent(sessionId, { type: "turn_completed", data: { status: "interrupted" } }, live);
          return;
        }
      } catch (err) {
        if (this.live.get(sessionId) === placeholder) this.live.delete(sessionId);
        await placeholder.conn.release().catch(() => undefined);
        this.db.setSandboxId(sessionId, null);
        if (placeholder.stopRequested) return;
        const message = err instanceof Error ? err.message : String(err);
        this.db.finishPrompt(promptId, "error");
        this.db.setState(sessionId, "error", message);
        this.record(sessionId, "error", { message, fatal: true }, undefined);
        this.record(sessionId, "status", { state: "error", detail: message }, undefined);
        void this.pumpMany([]);
        return;
      }
    }
    if (live.exited || (live.currentPromptId !== promptId && !live.turnActive)) {
      live.turnActive = true;
      live.currentPromptId = promptId;
    }
    live.turnActive = true;
    live.currentPromptId = promptId;
    try {
      await live.agent.deliver(text);
      const steers = live.pendingSteers.splice(0);
      for (const sText of steers) {
        await live.agent.steer(sText);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      live.turnActive = false;
      live.currentPromptId = null;
      this.db.finishPrompt(promptId, "error");
      this.db.setState(sessionId, "error", message);
      this.record(sessionId, "error", { message, fatal: true }, undefined);
      this.record(sessionId, "turn_completed", { status: "failed", promptId, error: message }, undefined);
      this.record(sessionId, "status", { state: "error", detail: message }, undefined);
      this.considerTriage(sessionId, "failed");
      void this.pumpMany([]);
    }
  }

  private onAgentEvent(sessionId: string, event: AgentEvent, sourceLive?: LiveSession): void {
    const session = this.db.getSession(sessionId);
    if (!session || session.deletedAt) return;
    const live = this.live.get(sessionId);
    if (sourceLive && live !== sourceLive) return;
    if (
      live &&
      !live.turnActive &&
      !live.provisioning &&
      session.state === "idle" &&
      (event.type === "message_delta" || event.type === "tool_call" || event.type === "tool_result")
    ) {
      // The agent started a turn on its own, for example to read a finished
      // background task. Show it as running and keep the sandbox.
      this.cancelIdleRelease(sessionId);
      live.turnActive = true;
      this.db.setState(sessionId, "running", null);
      this.record(sessionId, "status", { state: "running", queueDepth: this.db.queueDepth(sessionId), autonomous: true }, undefined);
    }
    if (event.type === "turn_completed") {
      const promptId = live?.currentPromptId ?? null;
      const status = String(event.data.status ?? "completed");
      if (promptId) {
        const promptStatus = status === "failed" ? "error" : status === "interrupted" ? "interrupted" : "done";
        this.db.finishPrompt(promptId, promptStatus);
      }
      if (live) {
        live.turnActive = false;
        live.currentPromptId = null;
      }
      this.record(sessionId, "turn_completed", { ...event.data, promptId }, event.raw);
      this.considerTriage(sessionId, status);
      const processExited = Boolean(event.data.processExited);
      if (processExited) {
        if (live) {
          live.exited = true;
          const conn = live.conn;
          this.live.delete(sessionId);
          this.trackRelease(sessionId, conn.release().catch(() => undefined));
        }
        this.db.setSandboxId(sessionId, null);
        const message = String(event.data.error ?? "agent process exited");
        this.db.setState(sessionId, "error", message);
        this.record(sessionId, "status", { state: "error", detail: message }, undefined);
        void this.pumpMany([]);
        return;
      }
      if (live?.stopRequested) {
        void this.release(sessionId, "stopped", null).then(() => this.pumpMany([]));
        return;
      }
      const queuedCount = this.db.queueDepth(sessionId);
      const plan = planAfterTurn({ stopRequested: false, queuedCount });
      if (!plan.startNext) {
        if (plan.state === "idle" && this.config.sandboxIdleMs <= 0) {
          if (live) {
            this.live.delete(sessionId);
            this.trackRelease(sessionId, this.releaseLive(live));
          }
          this.db.setSandboxId(sessionId, null);
        }
        this.db.setState(sessionId, plan.state, null);
        this.record(sessionId, "status", { state: plan.state, queueDepth: queuedCount }, undefined);
        if (plan.state === "idle" && this.config.sandboxIdleMs > 0) this.scheduleIdleRelease(sessionId);
        void this.pumpMany([]);
        return;
      }
      void this.pumpMany([sessionId]);
      return;
    }
    if (event.type === "error" && event.data.fatal && !live?.turnActive) {
      if (live) {
        live.exited = true;
        this.live.delete(sessionId);
        this.trackRelease(sessionId, this.releaseLive(live));
      }
      this.db.setSandboxId(sessionId, null);
      const message = String(event.data.message ?? "agent process exited");
      this.db.setState(sessionId, "error", message);
      this.record(sessionId, "error", event.data, event.raw);
      this.record(sessionId, "status", { state: "error", detail: message }, undefined);
      void this.pumpMany([]);
      return;
    }
    this.record(sessionId, event.type, event.data, event.raw);
  }

  private async release(sessionId: string, state: SessionState, error: string | null): Promise<void> {
    this.cancelIdleRelease(sessionId);
    const live = this.live.get(sessionId);
    this.live.delete(sessionId);
    this.db.setSandboxId(sessionId, null);
    if (live) this.trackRelease(sessionId, this.releaseLive(live));
    this.db.setState(sessionId, state, error);
    this.record(sessionId, "status", { state, queueDepth: this.db.queueDepth(sessionId), detail: error }, undefined);
  }

  private trackRelease(sessionId: string, work: Promise<void>): void {
    const prev = this.releasing.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => work.catch(() => undefined))
      .finally(() => {
        if (this.releasing.get(sessionId) === next) this.releasing.delete(sessionId);
      });
    this.releasing.set(sessionId, next);
  }

  private async waitReleasing(sessionId: string): Promise<void> {
    const pending = this.releasing.get(sessionId);
    if (pending) await pending.catch(() => undefined);
  }

  private async releaseLive(live: LiveSession): Promise<void> {
    await live.agent.close().catch(() => undefined);
    await live.conn.release().catch(() => undefined);
  }

  private scheduleIdleRelease(sessionId: string, delayMs = this.config.sandboxIdleMs): void {
    this.cancelIdleRelease(sessionId, true);
    if (!this.idleSince.has(sessionId)) this.idleSince.set(sessionId, Date.now());
    const run = async () => {
      this.idleTimers.delete(sessionId);
      // Ask the sandbox outside the actor: a slow RPC must not stall other sessions.
      const probe = this.live.get(sessionId);
      let busy = 0;
      let processes: string[] = [];
      if (probe && !probe.turnActive && probe.conn.activity) {
        const activity = await probe.conn.activity().catch(() => ({ busy: 0, processes: [] as string[] }));
        busy = activity.busy;
        processes = activity.processes;
      }
      await this.actor.run(async () => {
        const session = this.db.getSession(sessionId);
        const live = this.live.get(sessionId);
        if (!session || session.deletedAt || session.state !== "idle" || live?.turnActive) return;
        if (!live) return;
        const idleFor = Date.now() - (this.idleSince.get(sessionId) ?? Date.now());
        if (busy > 0 && idleFor < this.config.sandboxBusyMaxMs) {
          // Background work the agent started is still running: keep the sandbox.
          this.record(sessionId, "status", { state: "idle", queueDepth: 0, sandbox: "kept", busy, processes }, undefined);
          this.scheduleIdleRelease(sessionId, Math.min(BUSY_RECHECK_MS, Math.max(this.config.sandboxIdleMs, 10)));
          return;
        }
        this.idleSince.delete(sessionId);
        this.live.delete(sessionId);
        await this.releaseLive(live);
        this.db.setSandboxId(sessionId, null);
        this.record(
          sessionId,
          "status",
          { state: "idle", queueDepth: 0, sandbox: "released", ...(busy > 0 ? { busy, reason: "busy limit reached" } : {}) },
          undefined,
        );
      });
    };
    if (delayMs <= 0) {
      void run();
      return;
    }
    this.idleTimers.set(sessionId, setTimeout(() => void run(), delayMs));
  }

  private cancelIdleRelease(sessionId: string, keepIdleSince = false): void {
    if (!keepIdleSince) this.idleSince.delete(sessionId);
    const timer = this.idleTimers.get(sessionId);
    if (!timer) return;
    clearTimeout(timer);
    this.idleTimers.delete(sessionId);
  }

  /**
   * Decide whether this turn starts a triage. The xAI call runs off the actor lock,
   * serialized per session, and covers every finished prompt since the last success.
   */
  private considerTriage(sessionId: string, status: string): void {
    if (!this.attention || this.config.triageMode === "off") return;
    const live = this.live.get(sessionId);
    const goingIdle = this.db.queueDepth(sessionId) === 0 && !live?.turnActive && !live?.stopRequested;
    const immediate = terminalTurn(status) || this.assistantAsks(sessionId);
    const everyTurn = this.config.triageMode === "every_turn";
    if (!immediate && !everyTurn && !(this.config.triageMode === "idle" && goingIdle)) return;
    const prev = this.triageTail.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.attention?.review(sessionId))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[kennel] triage_error session=${sessionId}: ${message}`);
      });
    this.triageTail.set(sessionId, next);
  }

  private assistantAsks(sessionId: string): boolean {
    const latest = this.db.latestEventId(sessionId);
    const recent = this.db.eventsAfter(sessionId, Math.max(0, latest - 80), 80, { includeRaw: false });
    return heuristicHit(finalAssistantText(recent));
  }
}

/** How often a kept sandbox with background work is asked again. */
const BUSY_RECHECK_MS = 60_000;

function eventReadOptions(opts: EventQuery): { limit: number; types?: EventQuery["types"]; includeRaw: boolean } {
  const requested = opts.limit ?? 200;
  return {
    limit: Math.min(500, Math.max(1, Math.floor(requested))),
    ...(opts.types && opts.types.length > 0 ? { types: opts.types } : {}),
    includeRaw: opts.includeRaw === true,
  };
}

interface HistoryCache {
  key: number;
  history: TaskHistory;
  estimator: TaskEstimator;
  samplesByPrompt: Map<string, TaskSample>;
  excludedByPrompt: Map<string, string>;
}

function estimateRow(
  id: string,
  createdAt: string,
  source: EstimateInsert["source"],
  brief: string,
  repo: string | null,
  agent: string | null,
  estimate: TaskEstimate,
): EstimateInsert {
  return {
    id,
    createdAt,
    source,
    briefHash: briefHash(brief),
    briefLabel: briefLabel(brief),
    repo,
    agent,
    k: estimate.params.k,
    p50Minutes: estimate.p50Minutes,
    p80Minutes: estimate.p80Minutes,
    complexity: estimate.complexity.score,
    comparables: estimateComparables(estimate),
    sessionId: null,
    promptId: null,
    linkedAt: null,
    actualActiveMinutes: null,
    actualWallMinutes: null,
    actualStatus: null,
    actualAt: null,
    errorMinutes: null,
    absErrorMinutes: null,
    withinP80: null,
  };
}

function backfillRow(sample: TaskSample, estimate: TaskEstimate): EstimateInsert {
  return {
    ...estimateRow(`est_${createId()}`, sample.startedAt, "backfill", sample.text, sample.repo, sample.agent, estimate),
    sessionId: sample.sessionId,
    promptId: sample.promptId,
    linkedAt: sample.startedAt,
    actualActiveMinutes: sample.activeMinutes,
    actualWallMinutes: sample.wallMinutes,
    actualStatus: "completed",
    actualAt: sample.finishedAt,
    ...estimateError(estimate.p50Minutes, estimate.p80Minutes, sample.activeMinutes),
  };
}

function sameActual(row: EstimateRecord, next: EstimateActual): boolean {
  return (
    row.actualActiveMinutes === next.actualActiveMinutes &&
    row.actualWallMinutes === next.actualWallMinutes &&
    row.actualStatus === next.actualStatus &&
    row.actualAt === next.actualAt &&
    row.errorMinutes === next.errorMinutes &&
    row.absErrorMinutes === next.absErrorMinutes &&
    row.withinP80 === next.withinP80
  );
}
