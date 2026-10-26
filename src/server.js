import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listSessions, getSessionMessages, getSessionInfo, deleteSession, renameSession } from '@anthropic-ai/claude-agent-sdk';
import { Channel } from './channel.js';
import { Runner } from './runner.js';
import { runShell, killShell } from './shell.js';
import { resolveDroppedPaths } from './droppaths.js';
import { commandsFor } from './commands.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function startServer({ port }) {
  const token = randomBytes(24).toString('base64url');
  const settings = { autoAllow: false };
  const channels = new Map();
  const runners = new Map();
  const newSessions = new Map(); // id -> cwd, for sessions created here that have no transcript yet

  function channelFor(id) {
    if (!channels.has(id)) channels.set(id, new Channel());
    return channels.get(id);
  }

  async function cwdFor(id) {
    if (newSessions.has(id)) return newSessions.get(id);
    if (runners.has(id)) return runners.get(id).cwd;
    const info = await getSessionInfo(id);
    if (!info?.cwd) throw httpError(404, 'Session not found');
    return info.cwd;
  }

  async function runnerFor(id) {
    if (runners.has(id)) return runners.get(id);
    const cwd = await cwdFor(id);
    await assertDir(cwd);
    const runner = new Runner({
      sessionId: id,
      cwd,
      isNew: newSessions.has(id),
      channel: channelFor(id),
      settings,
      onClose: (r) => runners.get(id) === r && runners.delete(id),
    });
    newSessions.delete(id);
    runners.set(id, runner);
    return runner;
  }

  function authorized(req, url) {
    const given = Buffer.from(req.headers['x-token'] || url.searchParams.get('t') || '');
    const expected = Buffer.from(token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  async function handleApi(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
    const body = req.method === 'POST' ? await readJson(req) : {};

    if (parts[0] === 'settings') {
      if (req.method === 'POST' && typeof body.autoAllow === 'boolean') settings.autoAllow = body.autoAllow;
      return sendJson(res, settings);
    }

    if (parts[0] === 'resolve-paths' && req.method === 'POST') {
      const items = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
      return sendJson(res, { paths: await resolveDroppedPaths(items) });
    }

    if (parts[0] !== 'sessions') throw httpError(404, 'Not found');

    if (parts.length === 1 && req.method === 'GET') {
      const sessions = await listSessions({ limit: 500 });
      return sendJson(res, {
        sessions: sessions.map((s) => ({
          id: s.sessionId,
          title: s.customTitle || s.summary,
          cwd: s.cwd,
          lastModified: s.lastModified,
          busy: !!runners.get(s.sessionId)?.busy,
        })),
      });
    }

    if (parts[1] === 'new' && req.method === 'POST') {
      const cwd = String(body.cwd || '').trim();
      await assertDir(cwd);
      const id = randomUUID();
      newSessions.set(id, path.resolve(cwd));
      return sendJson(res, { id, cwd: path.resolve(cwd) });
    }

    const id = parts[1];
    if (!UUID_RE.test(id || '')) throw httpError(400, 'Bad session id');
    const action = parts[2];

    if (action === 'messages' && req.method === 'GET') {
      const messages = newSessions.has(id) ? [] : await getSessionMessages(id);
      const cwd = await cwdFor(id).catch(() => null);
      return sendJson(res, {
        cwd,
        busy: !!runners.get(id)?.busy,
        messages: messages.map((m) => ({ type: m.type, uuid: m.uuid, message: m.message, parent_tool_use_id: m.parent_tool_use_id })),
      });
    }

    if (action === 'commands' && req.method === 'GET') {
      const cwd = await cwdFor(id);
      await assertDir(cwd);
      return sendJson(res, { commands: await commandsFor(cwd, runners.get(id)) });
    }

    if (action === 'events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      res.on('close', () => clearInterval(ping));
      channelFor(id).subscribe(res);
      return;
    }

    if (req.method !== 'POST') throw httpError(404, 'Not found');

    if (action === 'send') {
      const text = String(body.text || '').trim();
      if (!text) throw httpError(400, 'Empty message');
      (await runnerFor(id)).send(text);
      return sendJson(res, { ok: true });
    }

    if (action === 'shell') {
      const command = String(body.command || '').trim();
      if (!command) throw httpError(400, 'Empty command');
      const cwd = await cwdFor(id);
      await assertDir(cwd);
      runShell(channelFor(id), cwd, command);
      return sendJson(res, { ok: true });
    }

    if (action === 'delete') {
      // Stop anything still running for this session first, so it can't write the file again.
      killShell(channelFor(id));
      const runner = runners.get(id);
      if (runner) {
        runner.close();
        await Promise.race([runner.done, new Promise((r) => setTimeout(r, 3000))]);
      }
      const wasNew = newSessions.delete(id);
      try {
        await deleteSession(id);
      } catch (err) {
        if (!wasNew) throw httpError(404, err.message || 'Session not found');
      }
      channels.delete(id);
      return sendJson(res, { ok: true });
    }

    if (action === 'rename') {
      const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!title) throw httpError(400, 'Empty title');
      if (newSessions.has(id)) throw httpError(400, 'Send a first message before renaming this conversation');
      await renameSession(id, title);
      return sendJson(res, { ok: true, title });
    }

    if (action === 'interrupt') {
      killShell(channelFor(id));
      await runners.get(id)?.interrupt();
      return sendJson(res, { ok: true });
    }

    if (action === 'permission') {
      const ok = runners.get(id)?.resolvePermission(String(body.id), {
        decision: ['allow', 'always', 'deny'].includes(body.decision) ? body.decision : 'deny',
        answers: body.answers && typeof body.answers === 'object' ? body.answers : undefined,
      });
      return sendJson(res, { ok: !!ok });
    }

    throw httpError(404, 'Not found');
  }

  const server = http.createServer(async (req, res) => {
    try {
      // Only answer requests addressed to this machine, so a web page on another
      // site can't reach the server through DNS rebinding.
      const host = req.headers.host || '';
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw httpError(403, 'Forbidden host');

      const url = new URL(req.url, `http://${host}`);
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
        return res.end(await readFile(path.join(PUBLIC_DIR, file)));
      }
      if (!url.pathname.startsWith('/api/')) throw httpError(404, 'Not found');
      if (!authorized(req, url)) throw httpError(401, 'Missing or wrong access token. Open the link printed by claude-web.');
      await handleApi(req, res, url);
    } catch (err) {
      if (res.headersSent) return res.end();
      sendJson(res, { error: err.message || String(err) }, err.status || 500);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const shutdown = () => {
    for (const runner of runners.values()) runner.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { url: `http://127.0.0.1:${port}/#t=${token}` };
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function assertDir(dir) {
  const info = await stat(dir || '.').catch(() => null);
  if (!dir || !info?.isDirectory()) throw httpError(400, `Folder not found: ${dir}`);
}

async function readJson(req) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
    throw httpError(415, 'Expected application/json');
  }
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw httpError(413, 'Request too large');
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw httpError(400, 'Invalid JSON');
  }
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
