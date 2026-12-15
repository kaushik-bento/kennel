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
  type PromptEstimate,
  type PromptResult,
  type CreateSessionResult,
  type SendPromptInput,
  type SessionState,
  type SessionView,
  type SummaryView,
} from "@kennel/core";
import { type ClaudeModelConfig, claudeModelConfig, resolveClaudeModels } from "./adapters/claude-models.js";
import type { AgentEvent, AgentStartOptions, RunningAgent } from "./adapters/types.js";
import { Actor, type ActorStats } from "./actor.js";
import { EventBus } from "./bus.js";
import type { KennelConfig } from "./config.js";
import { KennelDb, type EstimateActual, type EstimateInsert, type PromptRow, type SessionRow } from "./db.js";
import { KennelError } from "./errors.js";
import { DEFAULT_ACTION_TIMEOUT_MS, DEFAULT_MODAL_TIMEOUT_MS, DEFAULT_RPC_SLOW_TIMEOUT_MS, DEFAULT_RPC_TIMEOUT_MS, TimeoutError, withTimeout } from "./timeout.js";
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

export interface QueueHealth extends ActorStats {
  ok: boolean;
}

export class SessionManager implements KennelApi {
  private readonly actor: Actor;
  private readonly bus = new EventBus();
  private readonly live = new Map<string, LiveSession>();

  private readonly idleTimers = new Map<string, NodeJS.Timeout>();
  /** When each kept sandbox went idle, for the busy hard limit. */
  private readonly idleSince = new Map<string, number>();
  private readonly releasing = new Map<string, Promise<void>>();
  private readonly triageTail = new Map<string, Promise<void>>();
  /** Agent events waiting behind a state-changing event of the same session, in arrival order. */
  private readonly eventBacklog = new Map<string, Array<{ event: AgentEvent; source: LiveSession }>>();
  /** Sessions with a finish running outside the actor. */
  private readonly finishing = new Map<string, Promise<unknown>>();
  /** New-session provisioning is serialized per repo, off the actor: concurrent git worktree adds on one source repo conflict. */
  private readonly provisionLanes = new Map<string, Promise<unknown>>();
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
    this.actor = new Actor({ actionTimeoutMs: config.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS });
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
    this.actor
      .run(() => this.pumpMany(queued.map((session) => session.id)), "recover")
      .catch((err: unknown) => this.logFailure("recover", err));
  }

  /** Actor queue state for /health. A running or queued action older than the limit means kennel is jammed. */
  queueHealth(): QueueHealth {
    const stats = this.actor.stats();
    const limit = this.config.healthMaxAgeMs ?? this.config.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    return { ok: stats.runningForMs <= limit && stats.oldestQueuedMs <= limit, ...stats };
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

  async createSession(input: CreateSessionInput): Promise<CreateSessionResult> {
    const session = await this.provisionSession(input);
    if (!input.initialPrompt) return session;
    // The session exists either way; a rejected first prompt is reported, not thrown, so the caller keeps the id.
    try {
      const prompt = await this.sendPrompt(session.id, { text: input.initialPrompt, mode: "queue" });
      return { ...(await this.getSession(session.id)), prompt };
    } catch (err) {
      return { ...session, promptError: shortReason(err) };
    }
  }

  private async provisionSession(input: CreateSessionInput): Promise<SessionView> {
    if (input.agent !== "claude" && input.agent !== "codex" && input.agent !== "echo") {
      throw new KennelError(400, `unknown agent: ${input.agent}`);
    }
    const id = createId();
    const branch = branchName(id);
    // Provisioning talks to the sandbox, so it runs outside the actor (serialized on its own lane).
    const lane = this.provisionLanes.get(input.repo) ?? Promise.resolve();
    const provisioning = lane.catch(() => undefined).then(() =>
      this.sandboxCall(id, "provision", () => this.backend.provision({ sessionId: id, repo: input.repo, baseBranch: input.baseBranch, branch }), { slow: true }),
    );
    const tail = provisioning.catch(() => undefined);
    this.provisionLanes.set(input.repo, tail);
    void tail.then(() => {
      if (this.provisionLanes.get(input.repo) === tail) this.provisionLanes.delete(input.repo);
    });
    const prepared = await provisioning;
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
      return await this.actor.run(() => {
        this.db.insertSession(row);
        this.record(id, "status", { state: "idle", queueDepth: 0 }, undefined);
        return this.view(row);
      }, `createSession:${id}`);
    } catch (err) {
      await this.sandboxCall(id, "destroy", () => this.backend.destroy(row, true), { slow: true }).catch(() => undefined);
      throw err;
    }
  }

  listSessions(): Promise<SessionView[]> {
    return Promise.resolve(this.db.listSessions().map((row) => this.view(row)));
  }

  getSession(id: string): Promise<SessionView> {
    return Promise.resolve(this.view(this.require(id)));
  }

  async sendPrompt(id: string, input: SendPromptInput): Promise<PromptResult> {
    const sentAt = new Date();
    // Computed before the actor action so a history rebuild does not count against the action
    // timeout; the row is written inside the actor once the prompt exists. A failure is a string.
    const auto = input.estimateId ? null : this.autoEstimate(id, input);
    const outcome = await this.actor.run((): { result: PromptResult; steer?: LiveSession } => {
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
        const estimated: Pick<PromptResult, "estimate" | "estimateError"> = input.estimateId
          ? { estimate: this.promptEstimate(input.estimateId, "manual", sentAt) }
          : { estimate: null, estimateError: "steer joins the running turn, which keeps its own estimate" };
        const result: PromptResult = { promptId: prompt.id, delivery: "steered", state: "running", queueDepth: this.db.queueDepth(id), ...estimated };
        if (live.provisioning) {
          live.pendingSteers.push(input.text);
          this.record(id, "status", { state: "running", queueDepth: this.db.queueDepth(id), steer: input.text, promptId: prompt.id }, undefined);
          return { result };
        }
        return { result, steer: live };
      }
      // An estimate_task call with this sessionId and no promptId is waiting for this prompt; use it, not a second one.
      const pending = input.estimateId ? null : this.db.pendingSessionEstimate(id);
      const prompt = this.insertPrompt(id, input.text, input.mode, "queued");
      let estimated: Pick<PromptResult, "estimate" | "estimateError">;
      if (input.estimateId) {
        this.db.linkEstimate(input.estimateId, id, prompt.id);
        estimated = { estimate: this.promptEstimate(input.estimateId, "manual", sentAt) };
      } else if (pending) {
        this.db.setEstimatePrompt(pending, prompt.id);
        estimated = { estimate: this.promptEstimate(pending, "manual", sentAt) };
      } else {
        estimated = this.logAutoEstimate(auto, id, prompt.id, sentAt);
      }
      if (plan.type === "enqueue") {
        if (session.state !== plan.state) this.db.setState(id, plan.state, null);
        this.record(id, "status", { state: plan.state, queueDepth: this.db.queueDepth(id), promptId: prompt.id }, undefined);
        return {
          result: { promptId: prompt.id, delivery: "queued", state: plan.state, queueDepth: this.db.queueDepth(id), ...estimated },
        };
      }
      this.pumpMany([id]);
      const updated = this.require(id);
      return {
        result: {
          promptId: prompt.id,
          delivery: updated.state === "running" ? "started" : "queued",
          state: updated.state,
          queueDepth: this.db.queueDepth(id),
          ...estimated,
        },
      };
    }, `sendPrompt:${id}`);
    const live = outcome.steer;
    if (!live) return outcome.result;
    // The steer RPC runs outside the actor; a stuck sandbox fails this session only.
    await this.liveCall(id, live, "steer", () => live.agent.steer(input.text));
    await this.actor.run(() => {
      this.record(id, "status", { state: "running", queueDepth: this.db.queueDepth(id), steer: input.text, promptId: outcome.result.promptId }, undefined);
    }, `steered:${id}`);
    return { ...outcome.result, queueDepth: this.db.queueDepth(id) };
  }

  /**
   * Run the estimate_task estimator on a prompt about to be sent. Never throws: a failure
   * comes back as a short reason so the prompt still goes through. Returns null when no
   * estimate applies (a steer into a running turn, or the session is missing and the send will 404).
   */
  private autoEstimate(id: string, input: SendPromptInput): { brief: string; repo: string | null; agent: string; estimate: TaskEstimate } | string | null {
    try {
      const session = this.db.getSession(id);
      if (!session) return null;
      if (input.mode === "steer" && this.live.get(id)?.turnActive) return null;
      const estimate = this.historyForAutoEstimate().estimator.estimate({ brief: input.text, repo: session.repo, agent: session.agent });
      return { brief: input.text, repo: normalizeRepo(session.repo), agent: session.agent, estimate };
    } catch (err) {
      return `estimator failed: ${shortReason(err)}`;
    }
  }

  /** Log an auto estimate linked to its prompt. Never throws. */
  private logAutoEstimate(
    auto: ReturnType<SessionManager["autoEstimate"]>,
    sessionId: string,
    promptId: string,
    sentAt: Date,
  ): Pick<PromptResult, "estimate" | "estimateError"> {
    if (auto === null) return { estimate: null, estimateError: "no estimate for this prompt" };
    if (typeof auto === "string") return { estimate: null, estimateError: auto };
    try {
      const now = new Date().toISOString();
      const row: EstimateInsert = {
        ...estimateRow(`est_${createId()}`, now, "live", auto.brief, auto.repo, auto.agent, auto.estimate),
        sessionId,
        promptId,
        linkedAt: now,
      };
      this.db.insertEstimate(row);
      return { estimate: toPromptEstimate(row, "auto", sentAt) };
    } catch (err) {
      return { estimate: null, estimateError: `estimate log failed: ${shortReason(err)}` };
    }
  }

  private promptEstimate(estimateId: string, source: PromptEstimate["source"], sentAt: Date): PromptEstimate | null {
    const row = this.db.getEstimate(estimateId);
    return row ? toPromptEstimate(row, source, sentAt) : null;
  }

  /**
   * History for auto estimates. Every event changes the cache key, so with busy sessions
   * estimate_task rebuilds on nearly every call. Sending a prompt reuses a snapshot up to
   * AUTO_ESTIMATE_HISTORY_MAX_AGE_MS old instead; samples only change when turns finish.
   */
  private historyForAutoEstimate(): HistoryCache {
    const cached = this.historyCache;
    if (cached && Date.now() - cached.builtAt < AUTO_ESTIMATE_HISTORY_MAX_AGE_MS) return cached;
    return this.history();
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
    this.historyCache = { key, builtAt: Date.now(), history, estimator: new TaskEstimator(history.samples), samplesByPrompt, excludedByPrompt };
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

  async interrupt(id: string): Promise<SessionView> {
    const target = await this.actor.run((): LiveSession | null => {
      this.require(id);
      const live = this.live.get(id);
      if (!live?.turnActive) return null;
      if (live.provisioning) {
        live.interruptRequested = true;
        return null;
      }
      return live;
    }, `interrupt:${id}`);
    if (target) await this.liveCall(id, target, "interrupt", () => target.agent.interrupt());
    return this.view(this.require(id));
  }

  async stop(id: string): Promise<SessionView> {
    return this.actor.run(() => {
      this.require(id);
      this.cancelIdleRelease(id);
      this.db.cancelQueued(id);
      const live = this.live.get(id);
      if (live) live.stopRequested = true;
      this.db.finishRunning(id, "interrupted");
      // release() hands the live agent to a bounded background teardown that interrupts it first.
      this.release(id, "stopped", null);
      this.pumpMany([]);
      return this.view(this.require(id));
    }, `stop:${id}`);
  }

  resume(id: string): Promise<SessionView> {
    return this.actor.run(() => {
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
      this.pumpMany([id]);
      return this.view(this.require(id));
    }, `resume:${id}`);
  }

  async finishSession(id: string, input: FinishInput): Promise<FinishResult> {
    const session = await this.actor.run(() => {
      const session = this.require(id);
      if (session.state === "running" || session.state === "queued") {
        throw new KennelError(409, "session still has work in progress; wait, interrupt, or stop before finish");
      }
      if (this.finishing.has(id)) throw new KennelError(409, "finish already in progress");
      this.cancelIdleRelease(id);
      if (this.live.has(id)) this.release(id, session.state, session.error);
      return session;
    }, `finishSession:${id}`);
    // The sandbox work runs outside the actor. Prompts sent meanwhile stay queued until it is done.
    const work = (async () => {
      await this.waitReleasing(id);
      const events = this.db.eventsAfter(id, 0, 2000, { includeRaw: false }).map((event) => ({
        type: event.type,
        data: event.data,
      }));
      return this.sandboxCall(id, "finish", () => this.backend.finish(this.require(id), {
        commitMessage: input.commitMessage,
        openPr: input.openPr !== false,
        events,
      }), { slow: true });
    })();
    this.finishing.set(id, work);
    try {
      const result = await work;
      await this.actor.run(() => {
        this.record(id, "status", { state: session.state, finish: result }, undefined);
      }, `finished:${id}`);
      return { ...result, branch: session.branch };
    } finally {
      this.finishing.delete(id);
      if (!this.closed) {
        this.actor.run(() => this.pumpMany([id]), `afterFinish:${id}`).catch((err: unknown) => this.logFailure(`afterFinish:${id}`, err));
      }
    }
  }

  async closeSession(id: string, opts?: { cleanup?: boolean }): Promise<{ deleted: true; cleanup: boolean }> {
    await this.finishing.get(id)?.catch(() => undefined);
    const session = await this.actor.run(() => {
      const session = this.require(id);
      this.cancelIdleRelease(id);
      this.db.cancelQueued(id);
      const live = this.live.get(id);
      if (live) {
        live.stopRequested = true;
        this.live.delete(id);
        this.db.setSandboxId(id, null);
        this.trackRelease(id, this.releaseLive(live));
      }
      this.db.requeueRunning(id);
      this.db.cancelQueued(id);
      this.db.markDeleted(id);
      this.pumpMany([]);
      return session;
    }, `closeSession:${id}`);
    const cleanup = opts?.cleanup !== false;
    await this.waitReleasing(id);
    await this.sandboxCall(id, "destroy", () => this.backend.destroy(session, cleanup), { slow: true }).catch(() => undefined);
    return { deleted: true, cleanup };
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

  private claudeModels(): ClaudeModelConfig {
    return this.config.claudeModels ?? claudeModelConfig({});
  }

  private models(row: SessionRow): { effectiveModel: string | null; fallbackModel: string | null } {
    if (row.agent !== "claude") return { effectiveModel: row.model, fallbackModel: null };
    const resolved = resolveClaudeModels(row.model, this.claudeModels());
    return { effectiveModel: resolved.model, fallbackModel: resolved.fallbackModel };
  }

  /** Claude gets the resolved model and fallback; other agents keep their own default when unset. */
  private startModels(row: SessionRow): Pick<AgentStartOptions, "model" | "fallbackModel" | "fallbackCooldownMs"> {
    if (row.agent !== "claude") return row.model ? { model: row.model } : {};
    const config = this.claudeModels();
    const resolved = resolveClaudeModels(row.model, config);
    return { model: resolved.model, fallbackModel: resolved.fallbackModel, fallbackCooldownMs: config.fallbackCooldownMs };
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
      ...this.models(row),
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

  /**
   * Mark the next prompts running and launch their sandbox work outside the actor.
   * Must be called from inside an actor task (or another synchronous state change).
   */
  private pumpMany(sessionIds: string[]): void {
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
    for (const job of jobs) {
      job().catch((err: unknown) => this.logFailure("deliver", err));
    }
  }

  /**
   * Mark the next prompt running and claim the session's live slot (turnActive, or a
   * provisioning placeholder) so no second turn can start, then return the sandbox work.
   */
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
    if (others >= this.config.maxConcurrent || this.finishing.has(sessionId)) {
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
    if (!live || live.exited) {
      const placeholder = this.placeholder(session, next.id);
      this.live.set(sessionId, placeholder);
      return () => this.provisionAndDeliver(sessionId, next.id, next.text, placeholder);
    }
    live.turnActive = true;
    live.currentPromptId = next.id;
    return () => this.deliverTo(sessionId, live, next.id, next.text);
  }

  private placeholder(session: SessionRow, promptId: string): LiveSession {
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
    return placeholder;
  }

  /** Runs outside the actor. Each state change after a sandbox call is a short actor task. */
  private async provisionAndDeliver(sessionId: string, promptId: string, text: string, placeholder: LiveSession): Promise<void> {
    const stale = () => this.closed || this.live.get(sessionId) !== placeholder || placeholder.stopRequested;
    try {
      await this.waitReleasing(sessionId);
      if (stale()) return;
      const session = this.require(sessionId);
      const conn = await this.sandboxCall(sessionId, "acquire", () => this.backend.acquire(session), {
        slow: true,
        onLate: (late) => void late.release().catch(() => undefined),
      });
      placeholder.conn = conn;
      if (stale()) {
        this.trackRelease(sessionId, this.releaseLive(placeholder));
        return;
      }
      if (conn.sandboxId) {
        const sandboxId = conn.sandboxId;
        await this.actor.run(() => {
          if (!stale()) this.db.setSandboxId(sessionId, sandboxId);
        }, `acquired:${sessionId}`);
      }
      const agent = await this.sandboxCall(
        sessionId,
        "startAgent",
        () =>
          conn.startAgent({
            kind: session.agent,
            cwd: session.worktreePath,
            nativeId: session.nativeSessionId,
            ...this.startModels(session),
            permissions: session.permissions,
            onEvent: (event) => this.acceptAgentEvent(sessionId, event, placeholder),
            onNativeId: (nativeId) => {
              if (!this.closed) this.db.setNativeSessionId(sessionId, nativeId);
            },
          }),
        { slow: true, onLate: (late) => void late.close().catch(() => undefined) },
      );
      const next = await this.actor.run((): "deliver" | "done" => {
        placeholder.agent = agent;
        placeholder.provisioning = false;
        if (stale()) {
          this.trackRelease(sessionId, this.releaseLive(placeholder));
          return "done";
        }
        if (placeholder.interruptRequested) {
          placeholder.interruptRequested = false;
          this.acceptAgentEvent(sessionId, { type: "turn_completed", data: { status: "interrupted" } }, placeholder);
          return "done";
        }
        return "deliver";
      }, `provisioned:${sessionId}`);
      if (next === "deliver") await this.deliverTo(sessionId, placeholder, promptId, text);
    } catch (err) {
      const message = errorMessage(err);
      await this.actor.run(() => {
        const current = this.live.get(sessionId);
        if (current === placeholder) this.live.delete(sessionId);
        this.trackRelease(sessionId, this.releaseLive(placeholder));
        if (this.closed) return;
        if (!current || current === placeholder) this.db.setSandboxId(sessionId, null);
        if (placeholder.stopRequested || current !== placeholder) return;
        this.db.finishPrompt(promptId, "error");
        this.db.setState(sessionId, "error", message);
        this.record(sessionId, "error", { message, fatal: true }, undefined);
        this.record(sessionId, "status", { state: "error", detail: message }, undefined);
        this.pumpMany([]);
      }, `provisionFailed:${sessionId}`);
    }
  }

  /** Deliver the prompt (and steers sent while provisioning) outside the actor. */
  private async deliverTo(sessionId: string, live: LiveSession, promptId: string, text: string): Promise<void> {
    try {
      await this.sandboxCall(sessionId, "deliver", () => live.agent.deliver(text));
      const steers = live.pendingSteers.splice(0);
      for (const sText of steers) {
        await this.sandboxCall(sessionId, "steer", () => live.agent.steer(sText));
      }
    } catch (err) {
      await this.actor.run(() => this.failLive(sessionId, live, errorMessage(err), promptId), `deliverFailed:${sessionId}`);
    }
  }

  /**
   * A sandbox call failed or hung: fail the turn, put the session in error, and
   * tear the sandbox down in the background. Runs inside the actor.
   */
  private failLive(sessionId: string, live: LiveSession, message: string, promptId: string | null): void {
    if (this.closed || this.live.get(sessionId) !== live || live.stopRequested) return;
    const session = this.db.getSession(sessionId);
    if (!session || session.deletedAt) return;
    // The prompt whose delivery failed may already have finished; then fail the current turn, if any.
    const candidate = live.currentPromptId ?? promptId;
    const failedPrompt = candidate && this.db.getPrompt(candidate)?.status === "running" ? candidate : null;
    live.turnActive = false;
    live.currentPromptId = null;
    this.live.delete(sessionId);
    this.db.setSandboxId(sessionId, null);
    this.trackRelease(sessionId, this.releaseLive(live));
    if (failedPrompt) this.db.finishPrompt(failedPrompt, "error");
    this.db.setState(sessionId, "error", message);
    this.record(sessionId, "error", { message, fatal: true }, undefined);
    this.record(sessionId, "turn_completed", { status: "failed", promptId: failedPrompt, error: message }, undefined);
    this.record(sessionId, "status", { state: "error", detail: message }, undefined);
    this.considerTriage(sessionId, "failed");
    this.pumpMany([]);
  }

  /** A call on a live agent outside the actor. A timeout means the sandbox is stuck: fail the session. */
  private async liveCall(sessionId: string, live: LiveSession, op: string, work: () => Promise<void>): Promise<void> {
    try {
      await this.sandboxCall(sessionId, op, work);
    } catch (err) {
      if (err instanceof TimeoutError) {
        await this.actor.run(() => this.failLive(sessionId, live, err.message, null), `${op}Failed:${sessionId}`).catch(() => undefined);
      }
      throw err;
    }
  }

  /**
   * Agent events arrive here from the sandbox. Plain output (message_delta,
   * tool_call, tool_result) is written straight to the database and the bus,
   * not through the actor, so a jammed actor cannot stop output being saved.
   * Events that change session state go through a short actor task; later
   * events of that session wait behind it so per-session order is kept.
   */
  private acceptAgentEvent(sessionId: string, event: AgentEvent, source: LiveSession): void {
    if (this.closed) return;
    const backlog = this.eventBacklog.get(sessionId);
    if (backlog) {
      backlog.push({ event, source });
      return;
    }
    if (!this.changesState(sessionId, event, source)) {
      this.applyAgentEvent(sessionId, event, source);
      return;
    }
    this.eventBacklog.set(sessionId, [{ event, source }]);
    this.actor
      .run(() => {
        const queued = this.eventBacklog.get(sessionId) ?? [];
        // Drain until empty; events that arrive while draining (synchronously) are picked up too.
        for (let item = queued.shift(); item; item = queued.shift()) {
          if (!this.closed) this.applyAgentEvent(sessionId, item.event, item.source);
        }
        this.eventBacklog.delete(sessionId);
      }, `onAgentEvent:${sessionId}`)
      .catch((err: unknown) => {
        // The watchdog failed the task: do not leave later events parked forever.
        const left = this.eventBacklog.get(sessionId) ?? [];
        this.eventBacklog.delete(sessionId);
        this.logFailure(`onAgentEvent:${sessionId}`, err);
        for (const item of left) this.acceptAgentEvent(sessionId, item.event, item.source);
      });
  }

  private changesState(sessionId: string, event: AgentEvent, source: LiveSession): boolean {
    if (event.type === "turn_completed") return true;
    if (event.type === "error") return Boolean(event.data.fatal);
    const live = this.live.get(sessionId);
    // An idle agent starting a turn on its own flips the session to running.
    return Boolean(live && live === source && !live.turnActive && !live.provisioning);
  }

  private applyAgentEvent(sessionId: string, event: AgentEvent, source: LiveSession): void {
    try {
      this.onAgentEvent(sessionId, event, source);
    } catch (err) {
      this.logFailure(`event ${event.type} for ${sessionId}`, err);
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
        return;
      }
      if (live?.stopRequested) {
        this.release(sessionId, "stopped", null);
        this.pumpMany([]);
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
        this.pumpMany([]);
        return;
      }
      this.pumpMany([sessionId]);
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
      return;
    }
    this.record(sessionId, event.type, event.data, event.raw);
  }

  /** Drop the live agent and record the new state. The teardown itself runs in the background, bounded. */
  private release(sessionId: string, state: SessionState, error: string | null): void {
    this.cancelIdleRelease(sessionId);
    const live = this.live.get(sessionId);
    this.live.delete(sessionId);
    this.db.setSandboxId(sessionId, null);
    if (live) this.trackRelease(sessionId, this.releaseLive(live, true));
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

  /** Tear a live agent down. Every step is bounded, so this never hangs on a stuck sandbox. */
  private async releaseLive(live: LiveSession, interrupt = false): Promise<void> {
    const id = live.conn.sandboxId ?? "sandbox";
    if (interrupt && live.turnActive && !live.provisioning) {
      await this.sandboxCall(id, "interrupt", () => live.agent.interrupt()).catch(() => undefined);
    }
    await this.sandboxCall(id, "close", () => live.agent.close()).catch(() => undefined);
    await this.sandboxCall(id, "release", () => live.conn.release()).catch(() => undefined);
  }

  /**
   * Bound a call into a sandbox. Short calls (deliver, steer, interrupt, close,
   * activity) use the RPC timeout; acquire, startAgent, provision, finish, and
   * destroy cover several Modal and runner steps and get the slow bound.
   * `onLate` cleans up a result that arrives after the timeout.
   */
  private sandboxCall<T>(sessionId: string, op: string, work: () => Promise<T>, opts: { slow?: boolean; onLate?: (late: T) => void } = {}): Promise<T> {
    const fast = this.config.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    const slow = (this.config.rpcSlowTimeoutMs ?? DEFAULT_RPC_SLOW_TIMEOUT_MS) + 2 * (this.config.modalTimeoutMs ?? DEFAULT_MODAL_TIMEOUT_MS);
    let promise: Promise<T>;
    try {
      promise = work();
    } catch (err) {
      return Promise.reject(err);
    }
    const onLate = opts.onLate;
    return withTimeout(promise, opts.slow ? slow : fast, `sandbox ${op} for ${sessionId}`, () => {
      console.error(`[kennel] sandbox ${op} for ${sessionId} timed out`);
      if (onLate) promise.then(onLate, () => undefined);
    });
  }

  private logFailure(label: string, err: unknown): void {
    if (this.closed) return;
    console.error(`[kennel] ${label} failed: ${errorMessage(err)}`);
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
      const activityOf = probe?.conn.activity?.bind(probe.conn);
      if (probe && !probe.turnActive && activityOf) {
        const activity = await this.sandboxCall(sessionId, "activity", activityOf).catch(() => ({ busy: 0, processes: [] as string[] }));
        busy = activity.busy;
        processes = activity.processes;
      }
      if (this.closed) return;
      await this.actor.run(() => {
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
        this.trackRelease(sessionId, this.releaseLive(live));
        this.db.setSandboxId(sessionId, null);
        this.record(
          sessionId,
          "status",
          { state: "idle", queueDepth: 0, sandbox: "released", ...(busy > 0 ? { busy, reason: "busy limit reached" } : {}) },
          undefined,
        );
      }, `idleRelease:${sessionId}`);
    };
    const launch = () => {
      run().catch((err: unknown) => this.logFailure(`idleRelease:${sessionId}`, err));
    };
    if (delayMs <= 0) {
      launch();
      return;
    }
    this.idleTimers.set(sessionId, setTimeout(launch, delayMs));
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

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
  builtAt: number;
  history: TaskHistory;
  estimator: TaskEstimator;
  samplesByPrompt: Map<string, TaskSample>;
  excludedByPrompt: Map<string, string>;
}

const AUTO_ESTIMATE_HISTORY_MAX_AGE_MS = 30_000;

function toPromptEstimate(
  row: Pick<EstimateRecord, "id" | "p50Minutes" | "p80Minutes" | "comparables">,
  source: PromptEstimate["source"],
  sentAt: Date,
): PromptEstimate {
  return {
    estimateId: row.id,
    p50Minutes: row.p50Minutes,
    p80Minutes: row.p80Minutes,
    expectedFinishAt: new Date(sentAt.getTime() + row.p50Minutes * 60_000).toISOString(),
    k: row.comparables.length,
    source,
  };
}

function shortReason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.length > 120 ? `${message.slice(0, 117)}...` : message;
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
