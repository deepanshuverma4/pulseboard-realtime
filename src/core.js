// PulseBoard core domain logic + realtime event bus.
// Transport is Server-Sent Events (one-way server push, auto-reconnect);
// production mapping: Socket.IO/WebSockets + Redis pub/sub for multi-instance,
// PostgreSQL teams/tasks/comments, JWT auth on socket handshake.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
const err = (status, message) => Object.assign(new Error(message), { status });
export const COLUMNS = ['todo', 'in_progress', 'review', 'done'];
export const PRIORITIES = ['low', 'medium', 'high'];

export function createDb() {
  return { teams: new Map(), tasks: new Map(), comments: [], activity: [], bus: new EventEmitter() };
}
function emit(db, type, payload) {
  const event = { type, payload, at: new Date().toISOString() };
  db.activity.unshift(event);
  db.bus.emit('event', event);
  return event;
}
export function createTeam(db, { name, members = [] }) {
  if (!name) throw err(400, 'name required');
  const team = { id: randomUUID(), name, members };
  db.teams.set(team.id, team);
  return team;
}
export function createTask(db, { teamId, title, assignee = 'Unassigned', priority = 'medium', column = 'todo' }) {
  if (!db.teams.has(teamId)) throw err(404, 'team not found');
  if (!title || !PRIORITIES.includes(priority) || !COLUMNS.includes(column))
    throw err(400, 'title, valid priority and column required');
  const task = { id: randomUUID(), teamId, title, assignee, priority, column, createdAt: new Date().toISOString() };
  db.tasks.set(task.id, task);
  emit(db, 'task.created', task);
  return task;
}
export function moveTask(db, taskId, column) {
  const task = db.tasks.get(taskId);
  if (!task) throw err(404, 'task not found');
  if (!COLUMNS.includes(column)) throw err(400, 'invalid column');
  const from = task.column;
  task.column = column;
  emit(db, 'task.moved', { ...task, from });
  return task;
}
export function addComment(db, taskId, { author, body }) {
  if (!db.tasks.has(taskId)) throw err(404, 'task not found');
  if (!author || !body) throw err(400, 'author and body required');
  const comment = { id: randomUUID(), taskId, author, body, at: new Date().toISOString() };
  db.comments.push(comment);
  emit(db, 'comment.added', comment);
  return comment;
}
export function board(db, teamId) {
  if (!db.teams.has(teamId)) throw err(404, 'team not found');
  const grouped = Object.fromEntries(COLUMNS.map(c => [c, []]));
  for (const t of db.tasks.values()) if (t.teamId === teamId) grouped[t.column].push(t);
  return { team: db.teams.get(teamId), columns: grouped, activity: db.activity.slice(0, 20) };
}
export function seed(db) {
  const team = createTeam(db, { name: 'Product Squad', members: ['Deepanshu', 'Asha', 'Rohan'] });
  const a = createTask(db, { teamId: team.id, title: 'Design login screen', assignee: 'Asha', priority: 'high', column: 'in_progress' });
  createTask(db, { teamId: team.id, title: 'API rate limiting', assignee: 'Deepanshu', priority: 'medium' });
  createTask(db, { teamId: team.id, title: 'Write release notes', assignee: 'Rohan', priority: 'low', column: 'review' });
  addComment(db, a.id, { author: 'Deepanshu', body: 'Figma link added, please review.' });
  return { teamId: team.id };
}
