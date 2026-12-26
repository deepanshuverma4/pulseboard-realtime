import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import * as core from './core.js';

const db = core.createDb(); const seeded = core.seed(db);
const json = (res, s, b) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
const body = req => new Promise(r => { let d = ''; req.on('data', c => d += c); req.on('end', () => r(d ? JSON.parse(d) : {})); });

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x'); const p = url.pathname;
    if (p === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(await readFile(new URL('../public/index.html', import.meta.url))); }
    if (p === '/api/health') return json(res, 200, { ok: true, ...seeded });
    if (p === '/api/events') { // SSE realtime stream
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);
      const onEvent = e => res.write(`data: ${JSON.stringify(e)}\n\n`);
      db.bus.on('event', onEvent);
      req.on('close', () => db.bus.off('event', onEvent));
      return;
    }
    let m;
    if ((m = p.match(/^\/api\/teams\/([\w-]+)\/board$/))) return json(res, 200, core.board(db, m[1]));
    if (p === '/api/tasks' && req.method === 'POST') return json(res, 201, core.createTask(db, await body(req)));
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)\/move$/)) && req.method === 'POST')
      return json(res, 200, core.moveTask(db, m[1], (await body(req)).column));
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)\/comments$/)) && req.method === 'POST')
      return json(res, 201, core.addComment(db, m[1], await body(req)));
    json(res, 404, { error: 'not found' });
  } catch (e) { json(res, e.status || 500, { error: e.message }); }
}).listen(process.env.PORT || 4103, () => console.log('PulseBoard http://localhost:' + (process.env.PORT || 4103)));
