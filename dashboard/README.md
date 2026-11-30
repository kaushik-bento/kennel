# Agent workload dashboard (TAG-43)

A small, password-protected live view of how much work Grok Bot, Claude Code and Codex are doing, built
from kennel's own HTTP API. Self-contained: not part of the root workspace, build, or tests.

## What it shows
- Hero cards per agent: sessions working now (running + queued), active hours and prompts for Today / 7 days
  (ET day boundary). Grok Bot shows sessions in flight, sessions dispatched and prompts sent (derived from
  kennel; Grok Bot's own chat work isn't tracked). Unknown agent values get their own card.
- Needs attention: sessions in `error` or with an open urgent/warn flag.
- Sessions table (running first, then flagged, then most recently updated) with a detail drawer.
- Active hours per day for the last 7 days.

Prompt text from `/history` is never sent to the browser; worktree paths, sandbox ids, native session ids,
permissions and flag evidence are dropped server-side as well.

## Env vars
| var | purpose |
| --- | --- |
| `KENNEL_URL` | kennel base URL |
| `KENNEL_TOKEN` | kennel bearer token |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | Cloudflare Access service token headers |
| `DASHBOARD_PASSWORD` | the shared password; if unset the server refuses to serve (fail closed) |
| `SESSION_SECRET` | HMAC key for the session cookie; also required |
| `PORT` | default 8000 |
| `KENNEL_FIXTURE_DIR` | dev/test only: read `*.json` fixtures instead of calling kennel |

Kennel responses are cached for 15s. If kennel fails, the last good snapshot is served with `stale: true`;
with no snapshot `/api/workload` returns 502 with a short error.

## Auth
`POST /login` compares SHA-256 hashes of the password with `crypto.timingSafeEqual`, rate-limited to 10/min
per IP. Success sets `ad_session=<expiry>.<hmac>` (HttpOnly, SameSite=Lax, Secure except on localhost),
valid 7 days. `/logout` clears it. `/api/*` returns 401 JSON without it. `/healthz` is public.

## Run locally
```sh
cd dashboard
npm run dev          # fixtures, password "dev", http://localhost:8000
npm test             # node:test unit tests
npm install && npm run e2e   # Playwright (uses Chromium from PLAYWRIGHT_BROWSERS_PATH)
node fixtures/generate.mjs   # regenerate synthetic fixtures
```
Fixture timestamps are shifted at load so the newest one lands at "now".

## Deploy
```sh
modal secret create agent-dashboard-kennel KENNEL_URL=... KENNEL_TOKEN=... CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=...
modal secret create agent-dashboard-gate DASHBOARD_PASSWORD=... SESSION_SECRET=$(openssl rand -hex 32)
modal deploy dashboard/modal_app.py
```

## Rotate the password
Update the secret (`modal secret create agent-dashboard-gate --force DASHBOARD_PASSWORD=... SESSION_SECRET=...`)
and redeploy. Changing `SESSION_SECRET` also logs everyone out.
