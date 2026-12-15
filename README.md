# kennel

Kennel runs Claude Code and Codex as remote coding sessions. An orchestrator (Grok Bot, or anything else that speaks HTTP or MCP) creates a session, sends prompts, and reattaches to a stream of events. Humans can use the same API.

The control plane is a small Node 22 service: SQLite, a FIFO prompt queue, server-sent events, and an MCP endpoint. It does not use tmux. Each session runs in a pluggable sandbox:

- **`local`** — a git worktree and the agent process on the kennel host. This is the default so `npm test` and a laptop quickstart work without Modal.
- **`modal`** — one [Modal Sandbox](https://modal.com/docs/guide/sandbox) per session. This is the production backend. The worktree and the agent home directories live on a Modal Volume, so the sandbox can be torn down when the session is idle and recreated on the next prompt without losing Claude or Codex resume state.

## Quickstart (local)

```bash
npm ci
npm run build
export KENNEL_TOKEN="$(openssl rand -hex 24)"
export KENNEL_BACKEND=local
node --disable-warning=ExperimentalWarning packages/server/dist/index.js
```

The process listens on `127.0.0.1:8787` and prints a connector line you can paste into an MCP client. Point `repo` at a local checkout or a git URL the machine can clone.

```bash
curl -sS -H "Authorization: Bearer $KENNEL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"repo":"/path/to/repo","baseBranch":"main","agent":"echo"}' \
  http://127.0.0.1:8787/sessions
```

`echo` is a fake agent that streams the prompt back. Use it to try the API. `claude` and `codex` need the corresponding CLIs and credentials on the host when the backend is `local`.

## Production (Modal)

1. Build the agent image once. It contains git, `gh`, Node 22, Claude Code, Codex, and `kennel-runner`:

   ```bash
   export MODAL_TOKEN_ID=... MODAL_TOKEN_SECRET=...
   npx tsx deploy/modal/build-image.ts
   ```

   The definition is `deploy/modal/Dockerfile`. The script publishes it as `kennel-agent`.

2. Create a Modal Secret named `kennel-agent` (override with `KENNEL_MODAL_SECRET`) with the agent credentials. Kennel only passes the **name** to Modal. It never reads or logs the values.

   - `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` (if both are set inside the sandbox, Claude Code uses the API key)
   - `OPENAI_API_KEY`, or Codex's `~/.codex` auth if you bake it into the volume another way
   - `GITHUB_TOKEN` so `gh pr create` can open a pull request

3. Run the control plane with `KENNEL_BACKEND=modal`, plus `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` for the Modal SDK. Optional: `KENNEL_MODAL_APP`, `KENNEL_MODAL_IMAGE`, `KENNEL_MODAL_ENVIRONMENT`, `KENNEL_MODAL_SANDBOX_TIMEOUT_MS` (default 8 hours; Modal's own default of 5 minutes is too short for a coding turn), and `KENNEL_MODAL_EXTRA_SECRETS`, a comma list of extra Modal Secrets (for example eval keys such as `openai-eval-key,fish-audio-api-key`) attached to every sandbox by name. A missing one is logged and skipped.

`deploy/gcp/startup.sh` is an Ubuntu 24.04 boot script for that control plane. It installs Node 22 and git, clones kennel, reads `kennel-token`, `modal-token-id`, and `modal-token-secret` from GCP Secret Manager, and runs kennel under systemd. It does not install Claude Code or Codex on the VM.

### Why the runner uses sandbox stdio

Each sandbox execs `kennel-runner`, a small process that imports the same Claude and Codex adapters the local backend uses. The control plane talks to it with newline-framed JSON on the exec stdin/stdout stream (`Sandbox.exec` in the Modal JS SDK, `modal` npm package).

A Modal tunnel would expose an HTTP port, a public URL, and a second credential. The stdio stream is already authenticated as the Modal client, carries both directions, and closes when the sandbox is gone. Stray logs from the agents stay on the runner's stderr; stdout is reserved for the protocol (lines start with `KENNEL\t`).

### What persists, and when the sandbox stops

`POST /sessions` creates a Volume named `kennel-<id>`, mounts it at `/var/kennel`, clones the repo, and adds the worktree. `HOME` inside the sandbox is `/var/kennel/home`, so `~/.claude` and `~/.codex` are on the volume. The sandbox is then terminated. The session is idle.

When a turn finishes and the queue is empty, kennel keeps the sandbox and the agent process for `KENNEL_SANDBOX_IDLE_MS` (default 30 minutes). A prompt in that window goes to the same sandbox and the same agent process, so background shells and subagents keep running. When the window ends, kennel asks the runner for live processes the agent started (bun install, tsc, test runs, background shells). While there are any, the sandbox stays up, checked every minute, up to `KENNEL_SANDBOX_BUSY_MAX_MS` (default 3 hours) after the turn ended. Then the sandbox is released; the next prompt creates a new sandbox on the same volume and resumes the native Claude session id or Codex thread id. A turn the agent starts on its own while idle (for example after a background task finishes) shows the session as running and resets the window. Set `KENNEL_SANDBOX_IDLE_MS=0` to release right after each turn. Modal's `timeoutMs` is only a backstop for a leaked sandbox.

Session volumes are created as Modal VolumeFS v2. v1 volumes cap at 500,000 inodes, and one `bun install` of a large monorepo writes more than that (node_modules plus the bun cache), which fails as ENOSPC with the disk nearly empty. Package manager caches (`BUN_INSTALL_CACHE_DIR` at `/root/.bun/install/cache`, which env images pre-warm, and npm, yarn, pnpm, pip, turbo under `/tmp/kennel-cache`) stay on the sandbox's ephemeral root disk. Node gets `--max-old-space-size` at 60% of the sandbox memory so a full monorepo `tsc` does not stop at the default heap.

The base image has bun (pinned in `deploy/modal/Dockerfile`), Playwright Chromium with its system libraries and fonts (`PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`), and build tools. When an env profile image for the current lockfile is not published yet, kennel uses the newest image built for one of the last 8 lockfile revisions and tells the agent to reinstall dependencies, before it falls back to the base image.

Filesystem snapshots are a poor fit for this state: they exclude mounted volumes, and they expire (30 days by default). The Volume is the durable copy.

### Hung sandbox protection

One unresponsive sandbox must not stop the other sessions. Session state changes run through one serial queue (the actor), so nothing slow runs inside it: sandbox calls (provision, acquire, agent start, deliver, steer, interrupt, release, finish, destroy) run outside the queue with a timeout, and a short queued task records the outcome. A sandbox call that times out puts that session in `error` with a message like `sandbox deliver for <id> timed out after 45000ms`, and the sandbox is torn down in the background (also bounded). Agent output (`message_delta`, `tool_call`, `tool_result`) is written to the database directly, not through the queue; only `turn_completed` and other state changes are queued, and later events of that session wait behind them so order is kept.

| Variable | Default | Bounds |
| --- | --- | --- |
| `KENNEL_RPC_TIMEOUT_MS` | `45000` | runner `deliver`, `steer`, `interrupt`, `close`, `activity` |
| `KENNEL_RPC_SLOW_TIMEOUT_MS` | `120000` | runner `start`, `bootstrap` (clone and worktree), `finish` (commit, push, PR) |
| `KENNEL_MODAL_TIMEOUT_MS` | `60000` | Modal sandbox create, exec, and image, volume, and secret lookups |
| `KENNEL_ACTION_TIMEOUT_MS` | `60000` | watchdog for one queued action; past it the action is failed and the queue moves on |

Every action logs `[kennel] action start <label>` and `[kennel] action end <label> <ms>ms ok|error|timeout`. Labels hold only the action and session id, for example `sendPrompt:<id>`. A watchdog trip logs `[kennel] actor action '<label>' exceeded 60000ms, failing it`.

`GET /health` reports the queue, and returns `503` with `ok: false` when the running action or the oldest queued action is older than `KENNEL_ACTION_TIMEOUT_MS`:

```json
{ "ok": true, "service": "kennel", "queue": { "depth": 0, "runningAction": null, "runningForMs": 0, "oldestQueuedMs": 0 } }
```

### Why the control plane is not a Modal web endpoint

The Modal JS SDK is a client for sandboxes, volumes, images, and secrets. It does not deploy a long-lived Node server. A Python `@modal.web_server` wrapper could start this process, but it is a bad home for it:

- Web endpoints autoscale. SQLite needs one writer. A Volume-backed database file plus a second container corrupts it.
- Clients hold SSE connections and long-polls. Modal's HTTP proxy is built for request/response, not an always-on session broker.
- The control plane is a few hundred megabytes of RAM and should restart in place. A VM (or the Docker image in this repo) matches that. The sandboxes are the part that should scale to zero.

## API

Every route requires `Authorization: Bearer $KENNEL_TOKEN`. The comparison is a SHA-256 of both strings, then `timingSafeEqual`. The default bind is `127.0.0.1`. Set `KENNEL_HOST` to listen elsewhere.

| Method | Path | Body |
| --- | --- | --- |
| `POST` | `/sessions` | `{repo, baseBranch, agent: "claude"\|"codex"\|"echo", permissions?, model?}` |
| `GET` | `/sessions` | |
| `GET` | `/sessions/:id` | state `idle\|running\|queued\|stopped\|error`, queue depth, branch, worktree path, native id, backend, sandbox id, `sessionSummary`, `lastBatchSummary`, `openFlags` |
| `POST` | `/sessions/:id/prompts` | `{text, mode: "queue"\|"steer"}` |
| `GET` | `/sessions/:id/events` | SSE. `?after=` or `Last-Event-ID` replays. `?types=tool_call,error` filters. `?limit=` defaults to 200 (max 500). `?raw=1` includes the agent payload. `Accept: application/json` plus `?waitMs=` long-polls |
| `GET` | `/sessions/:id/summaries` | triage batch summaries, newest first. `?limit=` |
| `GET` | `/flags` | attention flags. `?sessionId=`, `?unacknowledged=false`, `?minSeverity=warn` |
| `POST` | `/flags/:id/ack` | mark a flag acknowledged |
| `GET` | `/digest` | every live session with its summary and open flags |
| `POST` | `/sessions/:id/interrupt` | stop the current turn, keep the queue |
| `POST` | `/sessions/:id/stop` | interrupt and clear the queue |
| `POST` | `/sessions/:id/resume` | start the worker again on the same native session id |
| `POST` | `/sessions/:id/finish` | `{commitMessage, openPr?: true}` commit, push, `gh pr create` when `gh` is available |
| `DELETE` | `/sessions/:id` | close. `?cleanup=false` keeps the worktree or Modal volume |
| `POST`/`GET`/`DELETE` | `/mcp` | streamable HTTP MCP, same bearer token |
| `GET` | `/health` | `{ok, service, queue: {depth, runningAction, runningForMs, oldestQueuedMs}}`; `503` when the action queue is jammed |

`queue` appends to a FIFO. An idle session starts the turn when a concurrency slot is free (`KENNEL_MAX_CONCURRENT`, default 4); otherwise the session state becomes `queued`. `steer` injects into the in-flight turn: Codex `turn/steer`, or a Claude streaming user message with `priority: "now"` and `origin.kind: "human"`. If nothing is running, `steer` starts a turn.

Events are monotonic per database and filtered per session: `message_delta`, `tool_call`, `tool_result`, `turn_completed` (status and token usage), `error`, `status`, and `attention`. The raw agent payload is stored but omitted from SSE and JSON reads unless `?raw=1` (MCP: `includeRaw: true`). A `types` filter is applied in SQL, and the cursor in the response is the last event returned, so a filtered client does not reread the same page. A server restart marks sessions that were `running` as `error` and puts the in-flight prompt back on the queue. `POST /resume` continues them. Sessions that were only `queued` are eligible to start on boot.

### Attention triage

When `XAI_API_KEY` is set, kennel asks xAI (`KENNEL_TRIAGE_MODEL`, default `grok-4.3`) whether a person should look. `KENNEL_TRIAGE_MODE` is `idle` (the default), `every_turn`, or `off`.

`idle` makes one call when the prompt queue drains, covering every turn since the last successful triage. It also calls immediately when a turn ends `failed`, `interrupted`, or `error`, and when the final assistant message looks like it is waiting: it ends with a question, or it mentions waiting for input or approval, an auth or permission failure, or a rate limit. `every_turn` calls after each turn. `off`, or a missing API key, never calls.

One request returns both the triage and the summaries. `batchSummary` is two to four sentences about the turns in that batch and is stored with `fromPromptId` and `toPromptId`. `sessionSummary` is a rolling summary of at most 150 words, rewritten from the previous one in the same call. A flag is stored only when `needsAttention` is true, and an `attention` event is emitted. `urgent` is a risky action, secrets exposure, a destructive operation, or a session error. `warn` is a blocked or waiting agent, a loop, failing tests, or an unverified claim of done. `info` is anything else worth noting. A reason of `agent_question` or `blocked` is stored as at least `warn`. `KENNEL_ATTENTION_WEBHOOK` receives the same JSON. A failed call is retried once, logged as `triage_error`, and does not fail the session; the prompts stay untriaged so the next trigger tries again.

The key and the webhook URL are control-plane only. They are removed from the environment passed to Claude and Codex, and they are not placed in the Modal sandbox.

### Permissions

```json
{
  "permissionMode": "acceptEdits",
  "allowedTools": ["Read", "Edit"],
  "disallowedTools": ["Bash"],
  "sandbox": "workspace-write",
  "approvalPolicy": "never",
  "networkAccess": true
}
```

Claude uses `permissionMode`, `allowedTools`, and `disallowedTools`. `bypassPermissions` also sets `allowDangerouslySkipPermissions`. Codex defaults to sandbox `workspace-write` and approval `never`. `sandbox` is `read-only`, `workspace-write`, or `danger-full-access`. If Codex still emits an approval request, kennel answers `{decision: "accept"}` when the policy is `never` and `{decision: "decline"}` otherwise, so a turn cannot sit waiting for a person.

### Claude auth

Claude is given a copy of the process environment with the triage key and webhook URL removed. `CLAUDE_CODE_OAUTH_TOKEN` is the subscription token. `ANTHROPIC_API_KEY` is the API key. `CLAUDE_CODE_USE_VERTEX=1` selects Vertex. On startup, if both the OAuth token and the API key are set, kennel warns that the API key wins.

### Claude models

Claude sessions run on **`claude-opus-5-5`** (Claude Opus 5.5, pinned by full ID, not the `opus` alias) unless the session sets `model`. **`claude-fable-5-2`** (Claude Fable 5.2) is the fallback. The control plane resolves both and sends them to the runner, so its environment decides for Modal sandboxes too:

| Variable | Default | Meaning |
| --- | --- | --- |
| `KENNEL_CLAUDE_DEFAULT_MODEL` | `claude-opus-5-5` | Model for sessions without `model`. The old name `KENNEL_CLAUDE_MODEL` still works. |
| `KENNEL_CLAUDE_FALLBACK_MODEL` | `claude-fable-5-2` | Fallback model. Empty or `none` turns fallback off. |
| `KENNEL_CLAUDE_FALLBACK_COOLDOWN_MS` | `3600000` (1 h) | How long a session stays on the fallback after an exhaustion error with no reset time. |

Fallback works in two layers:

1. **Native.** The Agent SDK `fallbackModel` option (CLI `--fallback-model`) is set whenever the fallback differs from the session's model. Claude Code switches to it when the main model is overloaded or unavailable and tries the main model again at the start of the next turn.
2. **Kennel.** If a turn still fails on the main model with a usage-limit, rate-limit (429), quota or overloaded (529) error, the adapter switches the same Claude session (`setModel`, same native session id) to the fallback, records a non-fatal `error` event with `data.modelFallback` (`from`, `to`, `until`, `reason`), and delivers the prompt again, once. The session stays on the fallback until the reset time from the rate-limit event, or for the cooldown when there is none; the first prompt after that goes back to the main model. The cooldown is shared by sessions in the same runner process. Other failures are reported as they are, and a failure on the fallback is not retried.

`get_session` and `list_sessions` show `model` (what the session asked for), `effectiveModel` (what it runs on after defaults) and `fallbackModel`. `turn_completed` events carry `data.model`, and `data.modelFallback: true` when the turn was retried on the fallback.

Auth does not change: subscription sessions still use `CLAUDE_CODE_OAUTH_TOKEN`. Fable 5.2, the fallback, needs Claude Code 2.1.321 or newer; kennel runs the Claude Code bundled with `@anthropic-ai/claude-agent-sdk` (0.3.330 bundles 2.1.330).

## MCP and Grok Bot

The same tools are on `POST /mcp` and in the `kennel-mcp` package, which is a stdio MCP server aimed at `npx`:

```bash
export KENNEL_URL=http://127.0.0.1:8787
export KENNEL_TOKEN=...
npx kennel-mcp
```

Tools: `create_session`, `list_sessions`, `get_session`, `send_prompt`, `get_events` (`after`, `waitMs`, `includeRaw` default false, `types`, `limit`), `interrupt`, `stop`, `resume`, `finish_session`, `close_session`, `list_flags`, `ack_flag`, `get_summaries`, `digest`. `get_session` and `list_sessions` include `sessionSummary`, `lastBatchSummary`, and `openFlags`.

In Grok Bot, add a custom connector either as a remote MCP server (`http://<host>:8787/mcp` plus `Authorization: Bearer $KENNEL_TOKEN`; the startup log prints the connector shape with the token redacted) or as the stdio command `npx kennel-mcp` with `KENNEL_URL` and `KENNEL_TOKEN`.

## Security

`KENNEL_TOKEN` is the root password for this service. Anyone who has it can create sessions and run agents.

`permissionMode: "bypassPermissions"`, Codex `approvalPolicy: "never"`, and `sandbox: "danger-full-access"` let the agent run commands and write files as the sandbox user. On the local backend that user is the kennel host user, so the blast radius is the host. On Modal the blast radius is that sandbox plus whatever the Modal Secret can reach (GitHub, the model providers, and the repo). Do not put production cloud credentials, database passwords, or broad cloud IAM keys on the host or in the agent secret. Prefer a GitHub token that can push one fork, and a model credential that can only run the agent.

Bind the control plane to localhost and put TLS and a network policy in front if anything other than the orchestrator can route to it. The Modal tokens on the control plane can create sandboxes; treat them like the kennel token.

## Task estimates

`estimate_task` (MCP) and `POST /estimate` (HTTP) answer "how long will this take?" from Kennel's own history, without a model call. The same brief, repo, agent and history always give the same answer.

- **History** (`GET /history`, MCP `task_history`): one sample per prompt, built from the session log of every session, including closed ones. Active time runs from the prompt's `status: running` event to its `turn_completed`, extended through any background continuation turns until the next prompt starts, minus gaps between events longer than 20 minutes. Interrupted and errored turns, steers, and tasks under a minute are excluded and listed with the reason. Each sample also records turns, output tokens, cost, files edited, approximate diff lines, and whether it ran e2e or touched UI.
- **Features** of the brief: distinct items (bullets or numbered points, else clauses), screens and files named, big-change verbs (rebuild, redesign, new) versus small-fix verbs (fix, remove, rename), UI versus backend, tests, e2e, screenshot checks, length, repo and agent. A fixed-weight complexity score (0 to 100) comes with the terms that drove it.
- **Matching**: BM25 over the brief text plus a weighted feature distance, scaled down for a different repo or agent. The k nearest past prompts are returned as evidence with their real durations.
- **Estimate**: the neighbours' similarity-weighted median, blended in log space with a least-squares fit of log(active minutes) on complexity, gives p50. p80 is the neighbours' 80th percentile, and at least 1.35 times p50.

```bash
curl -sS -H "Authorization: Bearer $KENNEL_TOKEN" -H "Content-Type: application/json" \
  -d '{"brief":"Rebuild the claim screen as a Slack-style thread","repo":"BentoLabs-ai/tago-demo","agent":"claude"}' \
  http://127.0.0.1:8787/estimate
```

**Automatic estimates.** `send_prompt` / `POST /sessions/:id/prompts` run the same estimator on the prompt text with the session's repo and agent, log the estimate linked to the new prompt, and return it, so callers do not need to call `estimate_task` first:

```json
{"promptId": "...", "delivery": "started", "state": "running", "queueDepth": 0,
 "estimate": {"estimateId": "est_...", "p50Minutes": 12, "p80Minutes": 20, "expectedFinishAt": "2026-12-15T10:12:00.000Z", "k": 5, "source": "auto"}}
```

`expectedFinishAt` is the send time plus p50; a queued prompt also waits for the prompts ahead of it. `k` is the number of comparable past tasks used. If you passed `estimateId`, or called `estimate_task` with this `sessionId` and no `promptId` beforehand, that estimate is linked and returned with `source: "manual"` and no second row is written. If the estimator fails the prompt is still sent, with `estimate: null` and a short `estimateError`; a steer into a running turn also gets `estimate: null`, because the running task keeps its own estimate. To keep sends fast, automatic estimates reuse a history snapshot up to 30 seconds old instead of rebuilding it on every event. `create_session` / `POST /sessions` accept `initialPrompt`, which is queued right after the session is created; the response then includes `prompt` (the send result with its estimate), or `promptError` if the prompt was rejected (the session still exists).

`kennel-estimate` runs the same code from a shell against a server (GET requests only, except `backfill`) or a saved history file: `kennel-estimate history --out h.json`, `kennel-estimate loo --history h.json [--calibrate]` (leave-one-out error and p80 coverage), `kennel-estimate estimate "brief" --repo org/name --agent claude`, and `kennel-estimate backfill [--history h.json] [--replace]`. `kennel estimate <command>` is the same CLI.

### Estimate log

Every estimate Kennel returns is written to an `estimates` table (created on boot; existing databases need no migration) and the response carries its `estimateId`. Each row stores a sha256 of the trimmed brief and a one-line label of its first ~80 characters with secret-looking strings redacted (long hex or base64 runs, `sk-…`, `ghp_…`, `Bearer …`, `password=…`). The full brief is never stored. The row also keeps repo, agent, k, p50, p80, the complexity score, and the comparables (session id, prompt id, active minutes and similarity only, no prompt text).

Link an estimate to the work it was for, in any of these ways:

- automatically, by `send_prompt` / `POST /sessions/:id/prompts` (see above);
- pass `estimateId` to `send_prompt` / `POST /sessions/:id/prompts` (a steer links to the task it joins);
- pass `sessionId` (and optionally `promptId`) to `estimate_task` / `POST /estimate`;
- `POST /estimates/:id/link {"sessionId": "...", "promptId": "..."}` or MCP `link_estimate`.

Without `promptId`, the estimate is linked to the next prompt sent to that session after the estimate was made. Once that prompt's turn becomes a history sample, the row gets `actualActiveMinutes`, `actualWallMinutes`, `actualStatus: "completed"`, `errorMinutes` (actual − p50, positive means it took longer), `absErrorMinutes` and `withinP80`. A turn that history excludes gets `actualStatus: "excluded:<reason>"` (for example `excluded:interrupted`, `excluded:too_short`) and no minutes. Actuals are reconciled when history is rebuilt and on every read, so there is no background job.

`GET /estimates?source=live|backfill|all&repo=&agent=&limit=200&linked=true|false` (MCP `estimate_accuracy`) returns rows newest first and a `summary` per source (`live`, `backfill`, `all`) over the whole filtered set: `count`, `withActual`, `medianAbsErrorMinutes`, `meanAbsErrorMinutes`, `meanErrorMinutes` (bias), `p80Coverage`, and `medianRatio` (actual / p50). `limit` caps the rows (maximum 2000), not the summary.

**Backfill** replays history without leakage: every completed sample is estimated by an estimator built only from samples that finished strictly before it started (`finishedAt < startedAt`), so only durations that were actually known at the time are used. Tasks still running when it started, later prompts (including later prompts in the same session) and the sample itself are never seen, and stored as a `source: "backfill"` row with `createdAt` set to the sample's start and its actual filled in. Samples with fewer than five samples finished before they started are skipped and counted. It runs in the background on boot for samples that do not have a row yet; `POST /estimates/backfill` runs it on demand and `{"replace": true}` recomputes every backfill row in place. There is at most one backfill row per prompt, and live rows are never touched.

## Environment profiles

A profile teaches a session how to run a repo's tests. Profiles are YAML files in `KENNEL_ENV_DIR` (or `./environments` when that directory exists). Each one matches a repository URL and describes apt packages, language runtimes, local services, setup commands, check tiers, and cache directories. `environments/example.yaml` is a generic example. Keep real profiles outside this repository.

`kennel env build <profile>` hashes the lockfiles named in the profile at the repo's default branch and publishes a Modal image `kennel-env-<profile>-<hash>`. The build clones that commit, runs the setup commands, and snapshots the local database directory into the image. A changed lockfile produces a new hash, so the next build does not reuse the old image. The control plane does the same check when a session starts. If that image is missing or the lookup fails, the session uses `kennel-agent`, logs the reason, and can rebuild in the background (`KENNEL_ENV_AUTOBUILD=0` disables the rebuild). The session is not blocked on the build. A profile file that does not parse is logged and skipped so one bad file does not stop the service.

### Running a pull request's CI on Modal

`kennel env ci <profile> --branch <branch>` runs the profile's CI suite against one branch in a single Modal sandbox started from the profile's environment image, instead of on hosted CI runners. The suite is the ordered `ci:` list of check tiers in the profile (override with `--tiers a,b`). Each tier runs with its own timeout (`--timeout`, default 45 minutes); a failed `install` tier skips the rest. The sandbox is sized for the largest tier (`cpu`, `memoryMiB`), or `--cpu` and `--memory`. It gets the build secret (`KENNEL_BUILD_SECRET`, for the clone) and `KENNEL_MODAL_EXTRA_SECRETS`, never the agent secret. Output is a pass, fail, or timeout line per tier with test (vitest and bun test), tsc error, and biome error counts; logs go to `$KENNEL_DATA_DIR/ci/` and `--out result.json` writes the same as JSON. The exit code is 0 only when every tier passed.

```bash
KENNEL_ENV_DIR=/var/kennel/profiles KENNEL_MODAL_IMAGE=kennel-agent-v2 KENNEL_BUILD_SECRET=kennel-build \
  node packages/server/dist/index.js env ci tag --branch fix/ci-powerbi-and-sso-jit --out /tmp/ci.json
```

An agent in a kennel session can be asked to run the same suite: "Run `kennel env ci tag --branch <branch>` from the control plane, or in this sandbox run each tier in the profile's `ci:` list in order and report pass/fail and test counts per tier."

The image build does not receive the agent secret. It receives `REPO_URL`, `GIT_SHA`, and a GitHub token: `GITHUB_TOKEN` or `GH_TOKEN` from the process, or the Modal secret named by `KENNEL_BUILD_SECRET` when the process has neither. Build logs are printed with those secret values redacted. A failed build names the image id and the command `modal image logs <id>`.

On a matched image, the first sandbox for a session copies the database snapshot onto the session volume and starts the local services. Nothing in the profile should point at a remote database. The agent receives `KENNEL_TESTING.md` in the worktree and, for Claude, the same text appended to its system prompt. Check tiers can be any name. A tier with `default: true` is part of the gate that must pass; `fast` and `targeted` are in that gate when `default` is omitted. `finish` adds a Kennel checks section to the pull request body from `.kennel/checks.jsonl` and from commands seen in the session. Those paths are left out of the commit.

The sandbox size is the profile's `sandbox` block, or the larger of the `fast` and `targeted` tiers. The `full` tier can ask for more CPU and memory than the session has.

## Develop

```bash
npm test
npm run typecheck
```

Node 22. Tests cover the queue and boot recovery, SSE replay (`after` and `Last-Event-ID`), filtered events, the Claude and Codex adapters against fakes, the Modal backend against an in-process runner that speaks the real protocol, and triage against a mocked xAI endpoint. They do not call Modal, Claude, Codex, or xAI.

SQLite comes from `node:sqlite`. The start script disables the experimental warning.

## Layout

- `packages/core` — types, the prompt state machine, bearer check
- `packages/server` — HTTP, SSE, SQLite, sandboxes, adapters, `kennel-runner`
- `packages/mcp` — `kennel-mcp` stdio proxy
- `deploy/gcp/startup.sh` — control-plane VM
- `deploy/modal` — agent image
