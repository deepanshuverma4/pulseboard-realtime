# PulseBoard — Real-Time Task Board

A production-depth, zero-dependency Node.js (≥20, ESM) kanban board: auth +
RBAC, labels, due dates, search/filters, notifications, analytics with
burndown, audit log, simulated background jobs, presence, rate limiting and
SSE realtime — in one small codebase that deploys free on Render
(`npm start`, binds `PORT`).

## Demo accounts (seeded "Product Squad" team)

| Role | Email | Password |
|---|---|---|
| owner | `demo@pulseboard.dev` | `demo12345` |
| member | `asha@pulseboard.dev` | `asha12345` |
| viewer (read-only) | `viewer@pulseboard.dev` | `viewer12345` |

Seeded with 7 tasks (incl. one overdue, one due-soon, three completed with
real `createdAt`/`completedAt` history), labels `bug`/`feature`/`urgent`,
a comment, and two queued background jobs.

## Features

- **Auth** — register/login, scrypt password hashing (salted, timing-safe
  compare), HMAC-signed bearer tokens with expiry (`AUTH_SECRET` env).
- **RBAC** — per-team roles `owner` / `member` / `viewer`; viewers are
  strictly read-only (403 on create/move/comment/edit/delete/labels/jobs),
  non-members get 403, only owners manage members.
- **Board** — columns `todo / in_progress / review / done`, priorities,
  assignee **by user** (validated team member), drag-and-drop **or**
  button/select move in the UI.
- **Labels** — create colored labels (`#rrggbb`), assign on create/update or
  via endpoint, filter board by label.
- **Due dates** — set/clear on create/edit; computed `overdue` and
  `dueSoon` (≤48h) flags; `?overdue=true` filter.
- **Search/filter** — `GET /api/teams/:id/board?q=&assignee=&priority=&label=&overdue=true`
  (q matches title + description), wired to UI filter controls.
- **Task CRUD** — create, detail (+comments), `PATCH` update, `DELETE`,
  move (sets/clears `completedAt`).
- **Notifications** — per-user, created on assign / comment / move (never
  self-notified), pushed live over SSE, mark one/all read.
- **Analytics** — tasks by column / priority / assignee, completion %,
  overdue & due-soon counts, average cycle time, and a 14-day **burndown**
  series derived from `createdAt`/`completedAt` timestamps. UI renders CSS
  bars + burndown columns (no chart CDN).
- **Audit log** — every mutation recorded with actor, action, task, team,
  detail, timestamp; `GET /api/teams/:id/audit?action=&actor=&taskId=`.
- **Background jobs (simulated queue)** — `due-date-reminder` and
  `daily-digest` jobs: enqueue → queue → process (worker simulation) →
  notifications + result counts. No cron daemon; processing is explicit.
- **Presence** — online users from live SSE connections + heartbeats
  (`POST /api/presence/heartbeat`, 15s SSE heartbeat events), shown in UI.
- **Realtime** — SSE at `GET /api/events?token=…`: `connected`, `task.*`,
  `comment.added`, `notification.created`, `label.created`, `job.*`,
  `presence`, `heartbeat`. Open two tabs/users to see live sync.
- **Rate limiting** — per-IP fixed window (default 600/min, env
  `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS`), `429` + `Retry-After` +
  `x-ratelimit-*` headers. SSE excluded (one long-lived connection).
- **Validation + structured errors** — every error is
  `{ error: { code, message, details? } }` with 400/401/403/404/409/413/429.
- **API docs** — `GET /api/docs` (route list) and `GET /api/openapi.json`
  (OpenAPI 3.0.3 spec).
- **UI** — single file, no CDN: login/register, kanban with drag-or-button
  move, create task (labels/due date/assignee/priority), label creation,
  search/filters, task detail with comments + edit/delete, notifications,
  analytics panel, activity feed, presence, jobs panel.

## API summary

```
POST /api/auth/register | /api/auth/login     GET  /api/auth/me
GET|POST /api/teams                            POST /api/teams/:id/members (owner)
GET  /api/teams/:id/board?q=&assignee=&priority=&label=&overdue=true
GET|POST /api/teams/:id/labels                 GET  /api/teams/:id/analytics
GET  /api/teams/:id/audit?action=&actor=&taskId=
POST /api/tasks   GET|PATCH|DELETE /api/tasks/:id
POST /api/tasks/:id/move | /labels | /comments   GET /api/tasks/:id/comments
GET  /api/notifications   POST /api/notifications/:id/read | /read-all
GET|POST /api/jobs        POST /api/jobs/process
GET  /api/presence        POST /api/presence/heartbeat
GET  /api/events?token=   (SSE)     GET /api/health | /api/docs | /api/openapi.json
```

## Architecture

```
src/core.js    domain logic (auth, RBAC, tasks, labels, notifications,
               analytics, audit, jobs, presence, rate limiter) + event bus
src/server.js  HTTP routing, auth/rate-limit middleware, SSE stream, docs
public/        single-file UI (no build step, no CDN)
test/          node:test unit + HTTP integration tests (zero dependencies)
```

### Production mapping

| This build | Production |
|---|---|
| In-memory Maps | **PostgreSQL** (users, teams, memberships, tasks, labels, comments, notifications, audit) |
| SSE + in-process EventEmitter | **Socket.IO / WebSockets + Redis pub/sub** for multi-instance fan-out |
| HMAC bearer token | **JWT** (same shape) or server sessions; refresh-token rotation |
| Simulated job queue | **BullMQ (Redis) / SQS** workers + scheduler for reminders/digests |
| Presence map + heartbeat | Redis presence with TTL, socket connect/disconnect hooks |
| Per-IP in-memory limiter | Redis-backed limiter / API gateway |
| Single-file UI | React/Next.js board consuming the same API |

SSE was chosen over WebSockets because board updates are server→client;
auto-reconnect is built in and it passes plain HTTP proxies. Typing
indicators/cursors would justify WebSockets.

## Run / test / deploy

```bash
npm test     # 11 tests: auth+RBAC, labels, due/overdue, search, notifications,
             # analytics/burndown, audit, jobs, presence, rate limit, HTTP+SSE
npm start    # http://localhost:4103 (or $PORT)
```

Render (free): Web Service → build command *(none)* → start `npm start`.
Set `AUTH_SECRET` in env. Note the free tier sleeps when idle.

## Honest mocks / scope

- **In-memory data**: everything resets on restart/redeploy/sleep; the seed
  team is recreated on boot. No database is connected.
- **Jobs are simulated**: queue + explicit process step, no real scheduler,
  email or push delivery — results land as in-app notifications.
- **Presence** is heartbeat/connection based, single-instance only.
- **Burndown** is computed from task timestamps (seeded history included),
  not from a separate event-sourcing store.
- Original portfolio build by Deepanshu Verma; no third-party code or assets.
