// PulseBoard core: auth, RBAC, teams/tasks/labels/comments, notifications,
// analytics, audit log, background-job simulation, presence, rate limiting.
// Zero dependencies. In-memory store (honest mock: resets on restart).
// Production mapping: PostgreSQL + JWT (or sessions), Socket.IO + Redis
// pub/sub for multi-instance fan-out, BullMQ/SQS for jobs, Redis presence.
import { EventEmitter } from 'node:events';
import { randomUUID, scryptSync, randomBytes, timingSafeEqual, createHmac } from 'node:crypto';

export const COLUMNS = ['todo', 'in_progress', 'review', 'done'];
export const PRIORITIES = ['low', 'medium', 'high'];
export const ROLES = ['owner', 'member', 'viewer'];
export const JOB_TYPES = ['due-date-reminder', 'daily-digest'];
const SECRET = process.env.AUTH_SECRET || 'pulseboard-dev-secret-change-in-production';
const DAY = 86400000;

export const err = (status, code, message, details) =>
  Object.assign(new Error(message), { status, code, details });
const bad = (msg, details) => err(400, 'VALIDATION_ERROR', msg, details);
const notFound = what => err(404, 'NOT_FOUND', `${what} not found`);
const forbidden = (msg = 'insufficient role for this team') => err(403, 'FORBIDDEN', msg);

export function createDb() {
  return {
    users: new Map(), usersByEmail: new Map(), teams: new Map(), tasks: new Map(),
    labels: new Map(), comments: [], notifications: [], audit: [], activity: [],
    jobs: [], presence: new Map(), bus: new EventEmitter(),
  };
}

/* ---------------- auth ---------------- */
export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}
export function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}
const b64u = buf => Buffer.from(buf).toString('base64url');
export function signToken(user, ttlMs = 7 * DAY) {
  const payload = b64u(JSON.stringify({ sub: user.id, email: user.email, exp: Date.now() + ttlMs }));
  const sig = createHmac('sha256', SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
export function verifyToken(db, token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) throw err(401, 'UNAUTHORIZED', 'missing or malformed token');
  const [payload, sig] = token.split('.');
  const expected = createHmac('sha256', SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw err(401, 'UNAUTHORIZED', 'invalid token signature');
  let data; try { data = JSON.parse(Buffer.from(payload, 'base64url').toString()); }
  catch { throw err(401, 'UNAUTHORIZED', 'invalid token payload'); }
  if (!data.exp || data.exp < Date.now()) throw err(401, 'TOKEN_EXPIRED', 'token expired');
  const user = db.users.get(data.sub);
  if (!user) throw err(401, 'UNAUTHORIZED', 'user no longer exists');
  return user;
}
export const publicUser = u => u && ({ id: u.id, name: u.name, email: u.email, createdAt: u.createdAt });

export function register(db, { name, email, password } = {}) {
  email = String(email || '').trim().toLowerCase();
  if (!name?.trim()) throw bad('name required', { field: 'name' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('valid email required', { field: 'email' });
  if (!password || password.length < 8) throw bad('password must be at least 8 characters', { field: 'password' });
  if (db.usersByEmail.has(email)) throw err(409, 'CONFLICT', 'email already registered');
  const user = { id: randomUUID(), name: name.trim(), email, passwordHash: hashPassword(password), createdAt: new Date().toISOString() };
  db.users.set(user.id, user); db.usersByEmail.set(email, user.id);
  return { user: publicUser(user), token: signToken(user) };
}
export function login(db, { email, password } = {}) {
  const id = db.usersByEmail.get(String(email || '').trim().toLowerCase());
  const user = id && db.users.get(id);
  if (!user || !verifyPassword(password || '', user.passwordHash))
    throw err(401, 'INVALID_CREDENTIALS', 'invalid email or password');
  return { user: publicUser(user), token: signToken(user) };
}

/* ---------------- events / audit / notifications ---------------- */
function emit(db, type, payload, actor = null, taskId = null, teamId = null) {
  const event = { type, payload, at: new Date().toISOString() };
  db.activity.unshift(event);
  db.audit.unshift({
    id: randomUUID(), actorId: actor?.id || null, actor: actor?.name || 'system',
    action: type, taskId: taskId || payload?.id || null, teamId: teamId || payload?.teamId || null,
    detail: payload?.title || payload?.body || payload?.message || '', at: event.at,
  });
  db.bus.emit('event', event);
  return event;
}
export function notify(db, userId, { type, message, taskId = null, teamId = null }, actor = null) {
  if (!userId || (actor && actor.id === userId)) return null;
  const n = { id: randomUUID(), userId, type, message, taskId, teamId, read: false, at: new Date().toISOString() };
  db.notifications.unshift(n);
  db.bus.emit('event', { type: 'notification.created', payload: n, at: n.at });
  return n;
}
export const listNotifications = (db, user) => db.notifications.filter(n => n.userId === user.id);
export function markNotificationRead(db, user, id) {
  const n = db.notifications.find(x => x.id === id && x.userId === user.id);
  if (!n) throw notFound('notification');
  n.read = true; return n;
}
export function markAllNotificationsRead(db, user) {
  let count = 0;
  for (const n of db.notifications) if (n.userId === user.id && !n.read) { n.read = true; count++; }
  return { marked: count };
}
export function auditLog(db, { teamId, actor, action, taskId } = {}) {
  return db.audit.filter(a =>
    (!teamId || a.teamId === teamId) && (!action || a.action === action) &&
    (!taskId || a.taskId === taskId) &&
    (!actor || a.actorId === actor || a.actor.toLowerCase().includes(String(actor).toLowerCase())));
}

/* ---------------- teams / RBAC ---------------- */
export function createTeam(db, { name } = {}, actor = null) {
  if (!name?.trim()) throw bad('name required', { field: 'name' });
  const team = { id: randomUUID(), name: name.trim(), members: [], createdAt: new Date().toISOString() };
  if (actor) team.members.push({ userId: actor.id, role: 'owner' });
  db.teams.set(team.id, team);
  emit(db, 'team.created', { id: team.id, teamId: team.id, title: team.name }, actor, null, team.id);
  return teamOut(db, team);
}
export function teamOut(db, team) {
  return {
    id: team.id, name: team.name, createdAt: team.createdAt,
    members: team.members.map(m => {
      const u = db.users.get(m.userId);
      return { userId: m.userId, role: m.role, name: u?.name || 'Unknown', email: u?.email || null };
    }),
  };
}
export const roleOf = (db, teamId, userId) =>
  db.teams.get(teamId)?.members.find(m => m.userId === userId)?.role || null;
export function requireRole(db, teamId, user, roles = ROLES) {
  if (!db.teams.has(teamId)) throw notFound('team');
  if (!user) return null; // internal/system call (seed, tests); HTTP layer always passes a user
  const role = roleOf(db, teamId, user.id);
  if (!role) throw forbidden('not a member of this team');
  if (!roles.includes(role)) throw forbidden(`role '${role}' cannot perform this action (viewer is read-only)`);
  return role;
}
const requireWrite = (db, teamId, actor) => requireRole(db, teamId, actor, ['owner', 'member']);
export function addMember(db, teamId, { email, userId, role = 'member' } = {}, actor) {
  requireRole(db, teamId, actor, ['owner']);
  if (!ROLES.includes(role)) throw bad(`role must be one of ${ROLES.join('/')}`, { field: 'role' });
  const targetId = userId || db.usersByEmail.get(String(email || '').trim().toLowerCase());
  const target = targetId && db.users.get(targetId);
  if (!target) throw notFound('user (they must register first)');
  const team = db.teams.get(teamId);
  const existing = team.members.find(m => m.userId === target.id);
  if (existing) existing.role = role; else team.members.push({ userId: target.id, role });
  emit(db, 'team.member_added', { teamId, title: `${target.name} as ${role}` }, actor, null, teamId);
  notify(db, target.id, { type: 'team.member_added', message: `You were added to ${team.name} as ${role}`, teamId }, actor);
  return teamOut(db, team);
}
export const listTeams = (db, user) =>
  [...db.teams.values()].filter(t => !user || roleOf(db, t.id, user.id)).map(t => teamOut(db, t));

/* ---------------- labels ---------------- */
export function createLabel(db, teamId, { name, color = '#6366f1' } = {}, actor = null) {
  requireWrite(db, teamId, actor);
  if (!name?.trim()) throw bad('label name required', { field: 'name' });
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw bad('color must be #rrggbb', { field: 'color' });
  if ([...db.labels.values()].some(l => l.teamId === teamId && l.name.toLowerCase() === name.trim().toLowerCase()))
    throw err(409, 'CONFLICT', 'label already exists in this team');
  const label = { id: randomUUID(), teamId, name: name.trim(), color };
  db.labels.set(label.id, label);
  emit(db, 'label.created', { ...label, title: label.name }, actor, null, teamId);
  return label;
}
export const listLabels = (db, teamId) => [...db.labels.values()].filter(l => l.teamId === teamId);
function validateLabels(db, teamId, labelIds = []) {
  if (!Array.isArray(labelIds)) throw bad('labelIds must be an array', { field: 'labelIds' });
  for (const id of labelIds) {
    const l = db.labels.get(id);
    if (!l || l.teamId !== teamId) throw bad(`label ${id} does not belong to this team`, { field: 'labelIds' });
  }
  return [...new Set(labelIds)];
}

/* ---------------- tasks ---------------- */
function resolveAssignee(db, teamId, { assigneeId, assignee }) {
  const team = db.teams.get(teamId);
  if (assigneeId) {
    if (!team.members.some(m => m.userId === assigneeId)) throw bad('assignee must be a team member', { field: 'assigneeId' });
    const u = db.users.get(assigneeId);
    return { assigneeId, assignee: u?.name || 'Unknown' };
  }
  if (assignee && assignee !== 'Unassigned') {
    const m = team.members.map(x => db.users.get(x.userId)).find(u => u && (u.name === assignee || u.email === assignee));
    if (!m) throw bad('assignee must be a team member (use assigneeId)', { field: 'assignee' });
    return { assigneeId: m.id, assignee: m.name };
  }
  return { assigneeId: null, assignee: 'Unassigned' };
}
function validateDue(dueDate) {
  if (dueDate == null || dueDate === '') return null;
  const d = new Date(dueDate);
  if (Number.isNaN(d.getTime())) throw bad('dueDate must be a valid date', { field: 'dueDate' });
  return d.toISOString();
}
export function decorate(db, task, now = Date.now()) {
  const due = task.dueDate ? new Date(task.dueDate).getTime() : null;
  return {
    ...task,
    labels: (task.labelIds || []).map(id => db.labels.get(id)).filter(Boolean),
    overdue: Boolean(due && task.column !== 'done' && due < now),
    dueSoon: Boolean(due && task.column !== 'done' && due >= now && due - now <= 48 * 3600000),
  };
}
export function createTask(db, input = {}, actor = null) {
  const { teamId, title, description = '', priority = 'medium', column = 'todo', labelIds = [], dueDate = null } = input;
  if (!db.teams.has(teamId)) throw notFound('team');
  requireWrite(db, teamId, actor);
  if (!title?.trim()) throw bad('title required', { field: 'title' });
  if (!PRIORITIES.includes(priority)) throw bad(`priority must be one of ${PRIORITIES.join('/')}`, { field: 'priority' });
  if (!COLUMNS.includes(column)) throw bad(`column must be one of ${COLUMNS.join('/')}`, { field: 'column' });
  const now = new Date().toISOString();
  const task = {
    id: randomUUID(), teamId, title: title.trim(), description,
    ...resolveAssignee(db, teamId, input), priority, column,
    labelIds: validateLabels(db, teamId, labelIds), dueDate: validateDue(dueDate),
    createdBy: actor?.id || null, createdAt: input.createdAt || now, updatedAt: now,
    completedAt: column === 'done' ? (input.completedAt || now) : null,
  };
  db.tasks.set(task.id, task);
  emit(db, 'task.created', decorate(db, task), actor, task.id, teamId);
  if (task.assigneeId) notify(db, task.assigneeId,
    { type: 'task.assigned', message: `You were assigned "${task.title}"`, taskId: task.id, teamId }, actor);
  return decorate(db, task);
}
function getTask(db, taskId) {
  const t = db.tasks.get(taskId);
  if (!t) throw notFound('task');
  return t;
}
export function updateTask(db, taskId, patch = {}, actor = null) {
  const task = getTask(db, taskId);
  requireWrite(db, task.teamId, actor);
  const prevAssignee = task.assigneeId;
  if (patch.title !== undefined) {
    if (!patch.title?.trim()) throw bad('title required', { field: 'title' });
    task.title = patch.title.trim();
  }
  if (patch.description !== undefined) task.description = patch.description;
  if (patch.priority !== undefined) {
    if (!PRIORITIES.includes(patch.priority)) throw bad('invalid priority', { field: 'priority' });
    task.priority = patch.priority;
  }
  if (patch.dueDate !== undefined) task.dueDate = validateDue(patch.dueDate);
  if (patch.labelIds !== undefined) task.labelIds = validateLabels(db, task.teamId, patch.labelIds);
  if (patch.assigneeId !== undefined || patch.assignee !== undefined)
    Object.assign(task, resolveAssignee(db, task.teamId, patch));
  task.updatedAt = new Date().toISOString();
  emit(db, 'task.updated', decorate(db, task), actor, task.id, task.teamId);
  if (task.assigneeId && task.assigneeId !== prevAssignee) notify(db, task.assigneeId,
    { type: 'task.assigned', message: `You were assigned "${task.title}"`, taskId: task.id, teamId: task.teamId }, actor);
  return decorate(db, task);
}
export function assignLabel(db, taskId, labelId, actor = null) {
  const task = getTask(db, taskId);
  requireWrite(db, task.teamId, actor);
  validateLabels(db, task.teamId, [labelId]);
  if (!task.labelIds.includes(labelId)) task.labelIds.push(labelId);
  task.updatedAt = new Date().toISOString();
  emit(db, 'task.label_assigned', decorate(db, task), actor, task.id, task.teamId);
  return decorate(db, task);
}
export function moveTask(db, taskId, column, actor = null) {
  const task = getTask(db, taskId);
  requireWrite(db, task.teamId, actor);
  if (!COLUMNS.includes(column)) throw bad('invalid column', { field: 'column' });
  const from = task.column;
  task.column = column;
  task.updatedAt = new Date().toISOString();
  task.completedAt = column === 'done' ? (task.completedAt || task.updatedAt) : null;
  emit(db, 'task.moved', { ...decorate(db, task), from }, actor, task.id, task.teamId);
  if (task.assigneeId) notify(db, task.assigneeId,
    { type: 'task.moved', message: `"${task.title}" moved ${from} → ${column}`, taskId: task.id, teamId: task.teamId }, actor);
  return decorate(db, task);
}
export function deleteTask(db, taskId, actor = null) {
  const task = getTask(db, taskId);
  requireWrite(db, task.teamId, actor);
  db.tasks.delete(taskId);
  db.comments = db.comments.filter(c => c.taskId !== taskId);
  emit(db, 'task.deleted', { id: taskId, teamId: task.teamId, title: task.title }, actor, taskId, task.teamId);
  return { deleted: true, id: taskId };
}
export function addComment(db, taskId, { body, author } = {}, actor = null) {
  const task = getTask(db, taskId);
  requireWrite(db, task.teamId, actor);
  if (!body?.trim()) throw bad('body required', { field: 'body' });
  const comment = {
    id: randomUUID(), taskId, authorId: actor?.id || null,
    author: actor?.name || author || 'Anonymous', body: body.trim(), at: new Date().toISOString(),
  };
  db.comments.push(comment);
  emit(db, 'comment.added', { ...comment, teamId: task.teamId, title: task.title }, actor, taskId, task.teamId);
  for (const uid of new Set([task.assigneeId, task.createdBy].filter(Boolean)))
    notify(db, uid, { type: 'comment.added', message: `${comment.author} commented on "${task.title}"`, taskId, teamId: task.teamId }, actor);
  return comment;
}
export const listComments = (db, taskId) => { getTask(db, taskId); return db.comments.filter(c => c.taskId === taskId); };
export function getTaskDetail(db, taskId, actor = null) {
  const task = getTask(db, taskId);
  requireRole(db, task.teamId, actor);
  return { ...decorate(db, task), comments: listComments(db, taskId) };
}

/* ---------------- board search/filter ---------------- */
export function board(db, teamId, filters = {}, actor = null) {
  if (!db.teams.has(teamId)) throw notFound('team');
  requireRole(db, teamId, actor);
  const now = Date.now();
  let tasks = [...db.tasks.values()].filter(t => t.teamId === teamId).map(t => decorate(db, t, now));
  const { q, assignee, priority, label, overdue } = filters;
  if (q) { const s = String(q).toLowerCase(); tasks = tasks.filter(t => (t.title + ' ' + t.description).toLowerCase().includes(s)); }
  if (assignee) tasks = tasks.filter(t => t.assigneeId === assignee || t.assignee.toLowerCase() === String(assignee).toLowerCase());
  if (priority) tasks = tasks.filter(t => t.priority === priority);
  if (label) tasks = tasks.filter(t => t.labels.some(l => l.id === label || l.name.toLowerCase() === String(label).toLowerCase()));
  if (overdue === true || overdue === 'true') tasks = tasks.filter(t => t.overdue);
  const columns = Object.fromEntries(COLUMNS.map(c => [c, tasks.filter(t => t.column === c)]));
  return {
    team: teamOut(db, db.teams.get(teamId)), columns, labels: listLabels(db, teamId),
    total: tasks.length, activity: db.activity.slice(0, 20),
  };
}

/* ---------------- analytics ---------------- */
export function analytics(db, teamId, actor = null, days = 14) {
  if (!db.teams.has(teamId)) throw notFound('team');
  requireRole(db, teamId, actor);
  const tasks = [...db.tasks.values()].filter(t => t.teamId === teamId);
  const count = fn => tasks.reduce((acc, t) => { const k = fn(t); acc[k] = (acc[k] || 0) + 1; return acc; }, {});
  const done = tasks.filter(t => t.column === 'done' && t.completedAt);
  const cycle = done.map(t => (new Date(t.completedAt) - new Date(t.createdAt)) / 3600000).filter(h => h >= 0);
  const burndown = [];
  for (let i = days - 1; i >= 0; i--) {
    const dayEnd = new Date(); dayEnd.setHours(23, 59, 59, 999); dayEnd.setTime(dayEnd.getTime() - i * DAY);
    const remaining = tasks.filter(t =>
      new Date(t.createdAt) <= dayEnd && (!t.completedAt || new Date(t.completedAt) > dayEnd)).length;
    const completed = tasks.filter(t => t.completedAt && new Date(t.completedAt) <= dayEnd).length;
    burndown.push({ date: dayEnd.toISOString().slice(0, 10), remaining, completed });
  }
  const decorated = tasks.map(t => decorate(db, t));
  return {
    teamId, total: tasks.length,
    byColumn: Object.fromEntries(COLUMNS.map(c => [c, tasks.filter(t => t.column === c).length])),
    byPriority: Object.fromEntries(PRIORITIES.map(p => [p, tasks.filter(t => t.priority === p).length])),
    byAssignee: count(t => t.assignee),
    completionPct: tasks.length ? Math.round(1000 * done.length / tasks.length) / 10 : 0,
    overdue: decorated.filter(t => t.overdue).length,
    dueSoon: decorated.filter(t => t.dueSoon).length,
    cycleTimeAvgHours: cycle.length ? Math.round(10 * cycle.reduce((a, b) => a + b, 0) / cycle.length) / 10 : null,
    burndown,
  };
}

/* ---------------- background jobs (simulated queue) ---------------- */
export function enqueueJob(db, { type, teamId = null } = {}, actor = null) {
  if (!JOB_TYPES.includes(type)) throw bad(`type must be one of ${JOB_TYPES.join('/')}`, { field: 'type' });
  if (teamId) requireWrite(db, teamId, actor);
  const job = { id: randomUUID(), type, teamId, status: 'queued', createdAt: new Date().toISOString(), processedAt: null, result: null };
  db.jobs.unshift(job);
  emit(db, 'job.queued', { id: job.id, teamId, title: type }, actor, null, teamId);
  return job;
}
export function processJobs(db, actor = null) {
  const processed = [];
  for (const job of db.jobs.filter(j => j.status === 'queued').reverse()) {
    job.status = 'running';
    let notified = 0;
    const tasks = [...db.tasks.values()].filter(t => !job.teamId || t.teamId === job.teamId);
    if (job.type === 'due-date-reminder') {
      for (const t of tasks.map(x => decorate(db, x))) {
        if ((t.overdue || t.dueSoon) && (t.assigneeId || t.createdBy)) {
          if (notify(db, t.assigneeId || t.createdBy, {
            type: 'due_reminder', taskId: t.id, teamId: t.teamId,
            message: t.overdue ? `"${t.title}" is overdue (due ${t.dueDate.slice(0, 10)})` : `"${t.title}" is due soon (${t.dueDate.slice(0, 10)})`,
          })) notified++;
        }
      }
      job.result = { remindersSent: notified };
    } else {
      const teams = [...db.teams.values()].filter(t => !job.teamId || t.id === job.teamId);
      for (const team of teams) for (const m of team.members) {
        const mine = tasks.filter(t => t.teamId === team.id && t.assigneeId === m.userId && t.column !== 'done');
        const od = mine.map(t => decorate(db, t)).filter(t => t.overdue).length;
        if (notify(db, m.userId, {
          type: 'daily_digest', teamId: team.id,
          message: `Daily digest (${team.name}): ${mine.length} open task(s) assigned to you, ${od} overdue`,
        })) notified++;
      }
      job.result = { digestsSent: notified };
    }
    job.status = 'completed'; job.processedAt = new Date().toISOString();
    emit(db, 'job.completed', { id: job.id, teamId: job.teamId, title: job.type }, actor, null, job.teamId);
    processed.push(job);
  }
  return processed;
}

/* ---------------- presence ---------------- */
export function heartbeat(db, user) {
  const p = db.presence.get(user.id) || { userId: user.id, connections: 0 };
  p.name = user.name; p.email = user.email; p.lastSeen = new Date().toISOString();
  db.presence.set(user.id, p);
  return p;
}
export function listPresence(db, withinMs = 45000) {
  const now = Date.now();
  return [...db.presence.values()]
    .map(p => ({ userId: p.userId, name: p.name, email: p.email, lastSeen: p.lastSeen, connections: p.connections,
      online: p.connections > 0 || now - new Date(p.lastSeen).getTime() < withinMs }))
    .filter(p => p.online);
}

/* ---------------- rate limiting ---------------- */
export function createRateLimiter({ windowMs = 60000, max = 600 } = {}) {
  const hits = new Map();
  return {
    check(key, now = Date.now()) {
      const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
      if (arr.length >= max) {
        hits.set(key, arr);
        return { allowed: false, limit: max, remaining: 0, retryAfterSec: Math.ceil((windowMs - (now - arr[0])) / 1000) };
      }
      arr.push(now); hits.set(key, arr);
      return { allowed: true, limit: max, remaining: max - arr.length, retryAfterSec: 0 };
    },
  };
}

/* ---------------- seed ---------------- */
export function seed(db) {
  const demo = register(db, { name: 'Deepanshu', email: 'demo@pulseboard.dev', password: 'demo12345' }).user;
  const asha = register(db, { name: 'Asha', email: 'asha@pulseboard.dev', password: 'asha12345' }).user;
  const rohan = register(db, { name: 'Rohan', email: 'viewer@pulseboard.dev', password: 'viewer12345' }).user;
  const demoUser = db.users.get(demo.id);
  const team = createTeam(db, { name: 'Product Squad' }, demoUser);
  addMember(db, team.id, { userId: asha.id, role: 'member' }, demoUser);
  addMember(db, team.id, { userId: rohan.id, role: 'viewer' }, demoUser);
  const bug = createLabel(db, team.id, { name: 'bug', color: '#ef4444' }, demoUser);
  const feature = createLabel(db, team.id, { name: 'feature', color: '#22c55e' }, demoUser);
  const urgent = createLabel(db, team.id, { name: 'urgent', color: '#f97316' }, demoUser);
  const iso = offsetDays => new Date(Date.now() + offsetDays * DAY).toISOString();
  const a = createTask(db, { teamId: team.id, title: 'Design login screen', description: 'Figma to responsive UI', assigneeId: asha.id, priority: 'high', column: 'in_progress', labelIds: [feature.id], dueDate: iso(1) }, demoUser);
  createTask(db, { teamId: team.id, title: 'API rate limiting', assigneeId: demo.id, priority: 'medium', labelIds: [feature.id], dueDate: iso(5) }, demoUser);
  createTask(db, { teamId: team.id, title: 'Fix overdue billing bug', assigneeId: asha.id, priority: 'high', labelIds: [bug.id, urgent.id], dueDate: iso(-2) }, demoUser);
  createTask(db, { teamId: team.id, title: 'Write release notes', assigneeId: demo.id, priority: 'low', column: 'review', dueDate: iso(2) }, demoUser);
  createTask(db, { teamId: team.id, title: 'Set up CI pipeline', assigneeId: demo.id, priority: 'medium', column: 'done', createdAt: iso(-8), completedAt: iso(-6) }, demoUser);
  createTask(db, { teamId: team.id, title: 'Ship onboarding email', assigneeId: asha.id, priority: 'low', column: 'done', createdAt: iso(-4), completedAt: iso(-3) }, demoUser);
  createTask(db, { teamId: team.id, title: 'Patch auth redirect', assigneeId: asha.id, priority: 'high', column: 'done', labelIds: [bug.id], createdAt: iso(-2), completedAt: iso(-1) }, demoUser);
  addComment(db, a.id, { body: 'Figma link added, please review.' }, demoUser);
  enqueueJob(db, { type: 'due-date-reminder', teamId: team.id }, demoUser);
  enqueueJob(db, { type: 'daily-digest', teamId: team.id }, demoUser);
  heartbeat(db, demoUser);
  return { teamId: team.id, demoUserId: demo.id };
}
