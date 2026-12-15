import type { EstimateComparable, EstimateSource, EstimateStats, ExcludedTurn, TaskEstimate, TaskSample } from "./estimate/index.js";

export const AGENT_KINDS = ["claude", "codex", "echo"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export const SESSION_STATES = ["idle", "running", "queued", "stopped", "error"] as const;
export type SessionState = (typeof SESSION_STATES)[number];

export const PROMPT_MODES = ["queue", "steer"] as const;
export type PromptMode = (typeof PROMPT_MODES)[number];

export const PERMISSION_MODES = [
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "dontAsk",
  "auto",
] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const SANDBOX_MODES = ["read-only", "workspace-write", "danger-full-access"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

/** Codex `approvalPolicy` values from the current app-server schema. */
export const APPROVAL_POLICIES = ["untrusted", "on-request", "never"] as const;
export type ApprovalPolicy = (typeof APPROVAL_POLICIES)[number];

export interface Permissions {
  permissionMode?: PermissionMode;
  allowedTools?: string[];
  disallowedTools?: string[];
  sandbox?: SandboxMode;
  approvalPolicy?: ApprovalPolicy;
  /** Codex workspace-write / read-only network access. Defaults to true for workspace-write. */
  networkAccess?: boolean;
}

export type SandboxBackendKind = "local" | "modal";

export interface SessionView {
  id: string;
  agent: AgentKind;
  repo: string;
  baseBranch: string;
  branch: string;
  worktreePath: string;
  state: SessionState;
  queueDepth: number;
  nativeSessionId: string | null;
  /** Model the session asked for. Null means the agent's default. */
  model: string | null;
  /**
   * Model kennel starts the agent on: `model`, else the configured default
   * (Claude: claude-opus-5-5). Null when the agent picks its own default (Codex).
   */
  effectiveModel: string | null;
  /** Claude: model used when the main one is overloaded or exhausted. Null when none. */
  fallbackModel: string | null;
  permissions: Permissions;
  error: string | null;
  backend: SandboxBackendKind;
  /** Modal sandbox id while one is running. Null on the local backend and after an idle shutdown. */
  sandboxId: string | null;
  /** Rolling summary of the whole session. Null until the first triage. */
  sessionSummary: string | null;
  /** Latest triage batch summary. Null until the first triage. */
  lastBatchSummary: string | null;
  /** Unacknowledged attention flags. */
  openFlags: number;
  createdAt: string;
  updatedAt: string;
}

export const KENNEL_EVENT_TYPES = [
  "message_delta",
  "tool_call",
  "tool_result",
  "turn_completed",
  "error",
  "status",
  "attention",
] as const;

export type KennelEventType = (typeof KENNEL_EVENT_TYPES)[number];

export const ATTENTION_SEVERITIES = ["info", "warn", "urgent"] as const;
export type AttentionSeverity = (typeof ATTENTION_SEVERITIES)[number];

export const ATTENTION_KINDS = [
  "agent_question",
  "blocked",
  "stuck_or_looping",
  "tests_failing",
  "risky_action",
  "claimed_done_unverified",
  "scope_drift",
  "error",
] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];

export const TRIAGE_MODES = ["idle", "every_turn", "off"] as const;
export type TriageMode = (typeof TRIAGE_MODES)[number];

export interface AttentionReason {
  kind: AttentionKind;
  summary: string;
  evidence: string;
}

export interface FlagView {
  id: string;
  sessionId: string;
  promptId: string | null;
  severity: AttentionSeverity;
  reasons: AttentionReason[];
  suggestedAction: string;
  createdAt: string;
  acknowledgedAt: string | null;
}

export interface SummaryView {
  id: string;
  sessionId: string;
  fromPromptId: string | null;
  toPromptId: string | null;
  summary: string;
  createdAt: string;
}

export interface DigestEntry {
  id: string;
  repo: string;
  agent: AgentKind;
  state: SessionState;
  sessionSummary: string | null;
  openFlags: number;
  highestSeverity: AttentionSeverity | null;
}

export interface EventQuery {
  after?: number;
  waitMs?: number;
  /** Include the raw agent payload. Default false. */
  includeRaw?: boolean;
  types?: KennelEventType[];
  limit?: number;
}

export interface KennelEvent {
  id: number;
  sessionId: string;
  type: KennelEventType;
  createdAt: string;
  data: Record<string, unknown>;
  raw?: unknown;
}

export interface PromptResult {
  promptId: string;
  delivery: "started" | "queued" | "steered";
  state: SessionState;
  queueDepth: number;
  /**
   * Time estimate for this prompt, already linked to it so its actual duration is recorded.
   * null when no estimate could be made or none applies; estimateError then says why.
   */
  estimate: PromptEstimate | null;
  estimateError?: string;
}

/** The estimate attached to a sent prompt. */
export interface PromptEstimate {
  estimateId: string;
  p50Minutes: number;
  p80Minutes: number;
  /** When the prompt was sent plus p50Minutes, as an ISO timestamp. A queued prompt also waits for the prompts ahead of it. */
  expectedFinishAt: string;
  /** Number of comparable past tasks the estimate was drawn from. */
  k: number;
  /** auto: made by send_prompt. manual: an estimate from estimate_task, passed as estimateId or linked to the session beforehand. */
  source: "auto" | "manual";
}

export interface FinishResult {
  committed: boolean;
  commit: string | null;
  branch: string;
  pushed: boolean;
  prUrl: string | null;
  prError: string | null;
}

export interface EventPage {
  events: KennelEvent[];
  cursor: number;
}

export interface CreateSessionInput {
  repo: string;
  baseBranch: string;
  agent: AgentKind;
  permissions?: Permissions;
  model?: string;
  /** Queue this prompt as soon as the session exists. Its estimate comes back in prompt.estimate. */
  initialPrompt?: string;
}

/** A created session. prompt is set when initialPrompt was given and accepted; promptError when it was rejected. */
export type CreateSessionResult = SessionView & { prompt?: PromptResult; promptError?: string };

export interface SendPromptInput {
  text: string;
  mode: PromptMode;
  /** Link this logged estimate to the prompt being sent. */
  estimateId?: string;
}

export interface FinishInput {
  commitMessage: string;
  openPr?: boolean;
}

export interface TaskHistory {
  samples: TaskSample[];
  excluded: ExcludedTurn[];
}

export interface TaskHistoryQuery {
  repo?: string;
  agent?: string;
  /** Most recent N samples. */
  limit?: number;
}

export interface EstimateTaskInput {
  /** The task brief you are about to send. */
  brief: string;
  repo?: string;
  agent?: string;
  /** Neighbours to use. Defaults to the calibrated value. */
  k?: number;
  /** Link the logged estimate to this session now. */
  sessionId?: string;
  /** Link to this prompt. With only sessionId, the next prompt sent to the session after the estimate is used. */
  promptId?: string;
}

/** An estimate as returned by estimateTask: the estimate plus the id of its row in the estimate log. */
export type LoggedTaskEstimate = TaskEstimate & { estimateId: string };

export type EstimateActualStatus = "completed" | "interrupted" | "error" | `excluded:${string}`;

/** One row of the estimate log. The brief itself is never stored, only its hash and a redacted label. */
export interface EstimateRecord {
  id: string;
  createdAt: string;
  source: EstimateSource;
  briefHash: string;
  briefLabel: string;
  repo: string | null;
  agent: string | null;
  k: number;
  p50Minutes: number;
  p80Minutes: number;
  complexity: number;
  comparables: EstimateComparable[];
  sessionId: string | null;
  promptId: string | null;
  linkedAt: string | null;
  actualActiveMinutes: number | null;
  actualWallMinutes: number | null;
  actualStatus: EstimateActualStatus | null;
  actualAt: string | null;
  /** actualActiveMinutes - p50Minutes. Positive means it took longer than the p50. */
  errorMinutes: number | null;
  absErrorMinutes: number | null;
  withinP80: boolean | null;
}

export interface EstimateQuery {
  source?: EstimateSource | "all";
  repo?: string;
  agent?: string;
  /** Rows returned, newest first. Default 200, maximum 2000. Summary stats ignore it. */
  limit?: number;
  /** true: only estimates linked to a session; false: only unlinked ones. */
  linked?: boolean;
}

export interface EstimateAccuracy {
  rows: EstimateRecord[];
  summary: { live: EstimateStats; backfill: EstimateStats; all: EstimateStats };
}

export interface LinkEstimateInput {
  sessionId: string;
  promptId?: string;
}

export interface EstimateBackfillResult {
  /** Backfill rows written (inserted or replaced) by this run. */
  written: number;
  /** Samples that already had a backfill row and were left alone. */
  unchanged: number;
  /** Samples skipped because fewer than 5 samples had finished before they started. */
  skipped: number;
  /** Backfill rows in the log after the run. */
  total: number;
}

/**
 * Operations exposed over HTTP and both MCP surfaces.
 * Tool handlers and the stdio proxy speak this interface only.
 */
export interface KennelApi {
  createSession(input: CreateSessionInput): Promise<CreateSessionResult>;
  listSessions(): Promise<SessionView[]>;
  getSession(id: string): Promise<SessionView>;
  sendPrompt(id: string, input: SendPromptInput): Promise<PromptResult>;
  getEvents(id: string, opts: EventQuery): Promise<EventPage>;
  interrupt(id: string): Promise<SessionView>;
  stop(id: string): Promise<SessionView>;
  resume(id: string): Promise<SessionView>;
  finishSession(id: string, input: FinishInput): Promise<FinishResult>;
  closeSession(id: string, opts?: { cleanup?: boolean }): Promise<{ deleted: true; cleanup: boolean }>;
  listFlags(opts: { sessionId?: string; unacknowledgedOnly?: boolean; minSeverity?: AttentionSeverity }): Promise<FlagView[]>;
  ackFlag(id: string): Promise<FlagView>;
  getSummaries(sessionId: string, opts?: { limit?: number }): Promise<SummaryView[]>;
  digest(): Promise<DigestEntry[]>;
  taskHistory(query?: TaskHistoryQuery): Promise<TaskHistory>;
  estimateTask(input: EstimateTaskInput): Promise<LoggedTaskEstimate>;
  linkEstimate(id: string, input: LinkEstimateInput): Promise<EstimateRecord>;
  estimateAccuracy(query?: EstimateQuery): Promise<EstimateAccuracy>;
  backfillEstimates(opts?: { replace?: boolean }): Promise<EstimateBackfillResult>;
}
