# PulseBoard — Real-Time Task Board
Teams, tasks, comments and live updates pushed to every open browser —
no refresh needed when a teammate moves a card.

## Features
- Kanban board (todo / in progress / review / done), priorities, assignees
- Create/move tasks and comment; every change broadcasts instantly
- Activity feed; UI on http://localhost:4103 (open two tabs to see sync)

## Architecture
`src/core.js` = domain logic + event bus (unit-tested) ·
`src/server.js` = HTTP API + Server-Sent Events stream · `public/` = UI.
Production mapping: React/Next.js board, NestJS WebSocket gateway
(Socket.IO), Redis pub/sub so events fan out across instances,
PostgreSQL teams/tasks/comments, JWT on socket handshake.

## Tradeoffs
- SSE chosen over WebSockets: server→client push is all a board needs,
  auto-reconnect is built in, and it works through plain HTTP proxies.
  Bidirectional features (typing indicators) would justify WebSockets.
- In-memory bus is single-instance; Redis pub/sub is the scale-out step.

## Run
```bash
npm test          # unit tests (node:test, zero dependencies)
npm start         # then open the URL printed in terminal
```
No external database or install step is needed for the demo: the data layer
is in-memory and seeded on boot, clearly marked in `src/core.js`.

## CI
`.github/workflows/ci.yml` runs `npm test` on every push/PR.

## Honest scope
This is an original portfolio build by Deepanshu Verma. Payments/billing are
mocked and data resets on restart; production swaps are listed below.
