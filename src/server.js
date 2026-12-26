// PulseBoard HTTP API + SSE realtime. Zero dependencies, Node >=20.
// Render free tier: binds process.env.PORT, start via `npm start`.
// In-memory store is an honest mock (resets on restart/sleep).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import * as core from './core.js';

const db = core.createDb();
const seeded = core.seed(db);
const limiter = core.createRateLimiter({
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60000),
  max: Number(process.env.RATE_LIMIT_MAX || 600),
});

const json = (res, s, b, headers = {}) => {
  res.writeHead(s, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(b));
};
const fail = (res, e) => json(res, e.status || 500, {
  error: { code: e.code || 'INTERNAL_ERROR', message: e.message, ...(e.details ? { details: e.details } : {}) },
});
const body = req => new Promise((resolve, reject) => {
  let d = '';
  req.on('data', c => { d += c; if (d.length > 1e6) reject(core.err(413, 'PAYLOAD_TOO_LARGE', 'body too large')); });
  req.on('end', () => {
    if (!d) return resolve({});
    try { resolve(JSON.parse(d)); } catch { reject(core.err(400, 'VALIDATION_ERROR', 'invalid JSON body')); }
  });
  req.on('error', reject);
});
function authUser(req, url) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : url.searchParams.get('token');
  return core.verifyToken(db, token);
}

const ROUTES = [
  ['GET', '/api/health', 'Health + seeded team id (public)'],
  ['GET', '/api/docs', 'This API documentation (public)'],
  ['GET', '/api/openapi.json', 'OpenAPI 3 spec (public)'],
  ['POST', '/api/auth/register', 'Register {name,email,password} -> {user,token}'],
  ['POST', '/api/auth/login', 'Login {email,password} -> {user,token}'],
  ['GET', '/api/auth/me', 'Current user (Bearer token)'],
  ['GET', '/api/teams', 'Teams the caller belongs to'],
  ['POST', '/api/teams', 'Create team (caller becomes owner)'],
  ['POST', '/api/teams/:id/members', 'Add/change member {email,role} (owner only)'],
  ['GET', '/api/teams/:id/board?q=&assignee=&priority=&label=&overdue=true', 'Kanban board with search/filters'],
  ['GET', '/api/teams/:id/labels', 'List labels'],
  ['POST', '/api/teams/:id/labels', 'Create label {name,color} (owner/member)'],
  ['GET', '/api/teams/:id/analytics', 'Counts, completion %, cycle time, 14-day burndown'],
  ['GET', '/api/teams/:id/audit?action=&actor=&taskId=', 'Audit log (actor/action/task/timestamp)'],
  ['POST', '/api/tasks', 'Create task {teamId,title,assigneeId,priority,column,labelIds,dueDate}'],
  ['GET', '/api/tasks/:id', 'Task detail + comments'],
  ['PATCH', '/api/tasks/:id', 'Update task (title/description/priority/dueDate/labelIds/assigneeId)'],
  ['DELETE', '/api/tasks/:id', 'Delete task'],
  ['POST', '/api/tasks/:id/move', 'Move task {column}'],
  ['POST', '/api/tasks/:id/labels', 'Assign label {labelId}'],
  ['GET', '/api/tasks/:id/comments', 'List comments'],
  ['POST', '/api/tasks/:id/comments', 'Add comment {body}'],
  ['GET', '/api/notifications', 'My notifications'],
  ['POST', '/api/notifications/:id/read', 'Mark one notification read'],
  ['POST', '/api/notifications/read-all', 'Mark all notifications read'],
  ['GET', '/api/jobs', 'Background job queue'],
  ['POST', '/api/jobs', 'Enqueue job {type: due-date-reminder|daily-digest, teamId}'],
  ['POST', '/api/jobs/process', 'Process all queued jobs (simulated worker)'],
  ['GET', '/api/presence', 'Online users (SSE connections + heartbeats)'],
  ['POST', '/api/presence/heartbeat', 'Presence heartbeat'],
  ['GET', '/api/events?token=', 'SSE realtime stream (task/comment/notification/presence events)'],
];
function openApi() {
  const paths = {};
  for (const [method, path, summary] of ROUTES) {
    const p = path.split('?')[0].replace(/:(\w+)/g, '{$1}');
    paths[p] = paths[p] || {};
    paths[p][method.toLowerCase()] = {
      summary,
      responses: { 200: { description: 'OK' }, 400: { description: 'Validation error' },
        401: { description: 'Unauthorized' }, 403: { description: 'Forbidden (RBAC)' },
        404: { description: 'Not found' }, 429: { description: 'Rate limited' } },
    };
  }
  return {
    openapi: '3.0.3',
    info: { title: 'PulseBoard API', version: '2.0.0',
      description: 'Realtime task board. Auth: Bearer HMAC token from /api/auth/login (demo@pulseboard.dev / demo12345). Errors: {error:{code,message,details?}}.' },
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    security: [{ bearerAuth: [] }],
    paths,
  };
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const method = req.method;
    const q = Object.fromEntries(url.searchParams);

    if (p === '/' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(await readFile(new URL('../public/index.html', import.meta.url)));
    }

    // Rate limiting on API (per client IP). SSE excluded: it is one long-lived connection.
    if (p.startsWith('/api/') && p !== '/api/events') {
      const r = limiter.check(req.socket.remoteAddress || 'unknown');
      res.setHeader('x-ratelimit-limit', r.limit);
      res.setHeader('x-ratelimit-remaining', r.remaining);
      if (!r.allowed) return json(res, 429,
        { error: { code: 'RATE_LIMITED', message: 'too many requests', details: { retryAfterSec: r.retryAfterSec } } },
        { 'retry-after': String(r.retryAfterSec) });
    }

    if (p === '/api/health') return json(res, 200, { ok: true, service: 'pulseboard', ...seeded, demo: 'demo@pulseboard.dev' });
    if (p === '/api/docs') return json(res, 200, {
      service: 'PulseBoard API', version: '2.0.0',
      auth: 'POST /api/auth/login then Authorization: Bearer <token>. Demo: demo@pulseboard.dev/demo12345 (owner), asha@pulseboard.dev/asha12345 (member), viewer@pulseboard.dev/viewer12345 (viewer, read-only).',
      errors: '{ error: { code, message, details? } } with 400/401/403/404/409/429',
      realtime: 'GET /api/events?token=<token> (SSE): connected, task.*, comment.added, notification.created, presence, heartbeat',
      routes: ROUTES.map(([m, path, summary]) => ({ method: m, path, summary })),
    });
    if (p === '/api/openapi.json') return json(res, 200, openApi());

    if (p === '/api/auth/register' && method === 'POST') return json(res, 201, core.register(db, await body(req)));
    if (p === '/api/auth/login' && method === 'POST') return json(res, 200, core.login(db, await body(req)));

    // Everything below requires auth.
    const user = authUser(req, url);

    if (p === '/api/events' && method === 'GET') {
      core.heartbeat(db, user);
      const presence = db.presence.get(user.id);
      presence.connections++;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = e => res.write(`data: ${JSON.stringify(e)}\n\n`);
      send({ type: 'connected', payload: { user: core.publicUser(user), presence: core.listPresence(db) }, at: new Date().toISOString() });
      db.bus.emit('event', { type: 'presence', payload: core.listPresence(db), at: new Date().toISOString() });
      const onEvent = e => send(e);
      db.bus.on('event', onEvent);
      const timer = setInterval(() => {
        core.heartbeat(db, user);
        send({ type: 'heartbeat', payload: { presence: core.listPresence(db) }, at: new Date().toISOString() });
      }, 15000);
      req.on('close', () => {
        clearInterval(timer);
        db.bus.off('event', onEvent);
        presence.connections = Math.max(0, presence.connections - 1);
        core.heartbeat(db, user);
        db.bus.emit('event', { type: 'presence', payload: core.listPresence(db), at: new Date().toISOString() });
      });
      return;
    }

    let m;
    if (p === '/api/auth/me') return json(res, 200, { user: core.publicUser(user), teams: core.listTeams(db, user) });
    if (p === '/api/teams' && method === 'GET') return json(res, 200, { teams: core.listTeams(db, user) });
    if (p === '/api/teams' && method === 'POST') return json(res, 201, core.createTeam(db, await body(req), user));
    if ((m = p.match(/^\/api\/teams\/([\w-]+)\/members$/)) && method === 'POST')
      return json(res, 200, core.addMember(db, m[1], await body(req), user));
    if ((m = p.match(/^\/api\/teams\/([\w-]+)\/board$/)) && method === 'GET')
      return json(res, 200, core.board(db, m[1], q, user));
    if ((m = p.match(/^\/api\/teams\/([\w-]+)\/labels$/)) && method === 'GET') {
      core.requireRole(db, m[1], user);
      return json(res, 200, { labels: core.listLabels(db, m[1]) });
    }
    if ((m = p.match(/^\/api\/teams\/([\w-]+)\/labels$/)) && method === 'POST')
      return json(res, 201, core.createLabel(db, m[1], await body(req), user));
    if ((m = p.match(/^\/api\/teams\/([\w-]+)\/analytics$/)) && method === 'GET')
      return json(res, 200, core.analytics(db, m[1], user));
    if ((m = p.match(/^\/api\/teams\/([\w-]+)\/audit$/)) && method === 'GET') {
      core.requireRole(db, m[1], user);
      return json(res, 200, { audit: core.auditLog(db, { teamId: m[1], actor: q.actor, action: q.action, taskId: q.taskId }) });
    }
    if (p === '/api/audit' && method === 'GET') {
      if (!q.teamId) throw core.err(400, 'VALIDATION_ERROR', 'teamId query required');
      core.requireRole(db, q.teamId, user);
      return json(res, 200, { audit: core.auditLog(db, q) });
    }

    if (p === '/api/tasks' && method === 'POST') return json(res, 201, core.createTask(db, await body(req), user));
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)$/)) && method === 'GET')
      return json(res, 200, core.getTaskDetail(db, m[1], user));
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)$/)) && method === 'PATCH')
      return json(res, 200, core.updateTask(db, m[1], await body(req), user));
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)$/)) && method === 'DELETE')
      return json(res, 200, core.deleteTask(db, m[1], user));
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)\/move$/)) && method === 'POST')
      return json(res, 200, core.moveTask(db, m[1], (await body(req)).column, user));
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)\/labels$/)) && method === 'POST')
      return json(res, 200, core.assignLabel(db, m[1], (await body(req)).labelId, user));
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)\/comments$/)) && method === 'GET') {
      const task = core.getTaskDetail(db, m[1], user);
      return json(res, 200, { comments: task.comments });
    }
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)\/comments$/)) && method === 'POST')
      return json(res, 201, core.addComment(db, m[1], await body(req), user));

    if (p === '/api/notifications' && method === 'GET')
      return json(res, 200, { notifications: core.listNotifications(db, user),
        unread: core.listNotifications(db, user).filter(n => !n.read).length });
    if (p === '/api/notifications/read-all' && method === 'POST')
      return json(res, 200, core.markAllNotificationsRead(db, user));
    if ((m = p.match(/^\/api\/notifications\/([\w-]+)\/read$/)) && method === 'POST')
      return json(res, 200, core.markNotificationRead(db, user, m[1]));

    if (p === '/api/jobs' && method === 'GET') return json(res, 200, { jobs: db.jobs });
    if (p === '/api/jobs' && method === 'POST') return json(res, 201, core.enqueueJob(db, await body(req), user));
    if (p === '/api/jobs/process' && method === 'POST')
      return json(res, 200, { processed: core.processJobs(db, user) });

    if (p === '/api/presence' && method === 'GET') return json(res, 200, { presence: core.listPresence(db) });
    if (p === '/api/presence/heartbeat' && method === 'POST') {
      core.heartbeat(db, user);
      return json(res, 200, { presence: core.listPresence(db) });
    }

    throw core.err(404, 'NOT_FOUND', `route not found: ${method} ${p}`);
  } catch (e) {
    if (!res.headersSent) fail(res, e);
    else res.end();
  }
});
if (process.argv[1] && import.meta.url === new URL('file://'+process.argv[1]).href) server.listen(process.env.PORT || 4103, () => console.log('PulseBoard http://localhost:' + (process.env.PORT || 4103)));
export default server;
