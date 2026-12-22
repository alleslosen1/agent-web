import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Channel } from './channel.js';
import { runShell, killShell } from './shell.js';
import { resolveDroppedPaths } from './droppaths.js';
import { claudeProvider } from './providers/claude.js';
import { geminiProvider } from './providers/gemini.js';
import { buildHandoffBrief } from './handoff.js';
import { getUsage } from './usage.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PROVIDERS = {
  claude: claudeProvider,
  gemini: geminiProvider,
};

export async function startServer({ port }) {
  const token = randomBytes(24).toString('base64url');
  // Tool calls are approved automatically unless turned off in the top bar.
  const settings = {
    autoAllow: true,
    models: {
      claude: '',
      gemini: geminiProvider.status().defaultModel || '',
    },
  };
  const channels = new Map();
  const runners = new Map();
  const newSessions = new Map(); // id -> { cwd, profile }, for sessions created here that have no transcript yet
  const sessionProfiles = new Map(); // id -> 'claude' | 'gemini'
  const sessionModels = new Map(); // id -> explicit model override ('' = CLI default)
  const sessionHistoryModels = new Map(); // id -> last model seen in saved transcript
  const idAliases = new Map(); // pending id -> real conversation_id assigned by agy

  function normalizeModel(value) {
    const s = String(value ?? '').trim();
    return s === 'default' ? '' : s;
  }

  function resolveId(id) {
    let cur = id;
    while (idAliases.has(cur)) cur = idAliases.get(cur);
    return cur;
  }

  function channelFor(id) {
    const rid = resolveId(id);
    if (!channels.has(rid)) channels.set(rid, new Channel());
    return channels.get(rid);
  }

  async function profileFor(id) {
    const rid = resolveId(id);
    if (newSessions.has(rid)) return newSessions.get(rid).profile;
    if (runners.has(rid)) return runners.get(rid).profile;
    if (sessionProfiles.has(rid)) return sessionProfiles.get(rid);
    if (await geminiProvider.hasSession(rid)) {
      sessionProfiles.set(rid, 'gemini');
      return 'gemini';
    }
    if (await claudeProvider.hasSession(rid)) {
      sessionProfiles.set(rid, 'claude');
      return 'claude';
    }
    return 'claude';
  }

  async function providerFor(id) {
    return PROVIDERS[await profileFor(id)] || claudeProvider;
  }

  async function cwdFor(id) {
    const rid = resolveId(id);
    if (newSessions.has(rid)) return newSessions.get(rid).cwd;
    if (runners.has(rid)) return runners.get(rid).cwd;
    const provider = await providerFor(rid);
    const cwd = await provider.getCwd(rid);
    if (!cwd) throw httpError(404, 'Session not found');
    return cwd;
  }

  function rebindSessionId(oldId, realId) {
    if (oldId === realId) return;
    idAliases.set(oldId, realId);
    const runner = runners.get(oldId);
    if (runner) {
      runners.delete(oldId);
      runners.set(realId, runner);
    }
    const ch = channels.get(oldId);
    if (ch) {
      channels.delete(oldId);
      channels.set(realId, ch);
    }
    const prof = sessionProfiles.get(oldId) || runner?.profile || 'gemini';
    sessionProfiles.set(realId, prof);
    if (sessionModels.has(oldId)) {
      sessionModels.set(realId, sessionModels.get(oldId));
      sessionModels.delete(oldId);
    }
    if (sessionHistoryModels.has(oldId)) {
      sessionHistoryModels.set(realId, sessionHistoryModels.get(oldId));
      sessionHistoryModels.delete(oldId);
    }
  }

  function modelForLaunch(rid, profile, isNew, provider) {
    if (sessionModels.has(rid)) return sessionModels.get(rid);
    if (isNew) return settings.models[profile] || '';
    const hist = sessionHistoryModels.get(rid);
    if (hist && typeof provider.resolveCachedModel === 'function') {
      const valid = provider.resolveCachedModel(hist);
      if (valid !== null) return valid;
    }
    return settings.models[profile] || '';
  }

  async function runnerFor(id) {
    const rid = resolveId(id);
    if (runners.has(rid)) return runners.get(rid);
    const cwd = await cwdFor(rid);
    await assertDir(cwd);
    const pending = newSessions.get(rid);
    const profile = await profileFor(rid);
    const provider = PROVIDERS[profile] || claudeProvider;
    const model = modelForLaunch(rid, profile, !!pending, provider);
    const runner = provider.createRunner({
      sessionId: rid,
      cwd,
      isNew: !!pending,
      model,
      channel: channelFor(rid),
      settings,
      onSessionId: (oldId, realId) => rebindSessionId(oldId, realId),
      onClose: (r) => {
        if (runners.get(r.sessionId) === r) runners.delete(r.sessionId);
        if (runners.get(rid) === r) runners.delete(rid);
      },
    });
    newSessions.delete(rid);
    sessionProfiles.set(rid, profile);
    runners.set(rid, runner);
    return runner;
  }

  function matches(given, expected) {
    const a = Buffer.from(given || '');
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  function authorized(req, url) {
    return matches(req.headers['x-token'] || url.searchParams.get('t'), token);
  }

  async function handleApi(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
    // Messages can carry pasted images, so sending allows a larger body.
    const limit = parts[2] === 'send' ? 40_000_000 : 1_000_000;
    const body = req.method === 'POST' ? await readJson(req, limit) : {};

    if (parts[0] === 'settings') {
      if (req.method === 'POST') {
        if (typeof body.autoAllow === 'boolean') settings.autoAllow = body.autoAllow;
        if (body.models && typeof body.models === 'object') {
          for (const p of ['claude', 'gemini']) {
            if (typeof body.models[p] === 'string') settings.models[p] = normalizeModel(body.models[p]);
          }
        }
      }
      return sendJson(res, { ...settings, gemini: geminiProvider.status() });
    }

    if (parts[0] === 'models' && req.method === 'GET') {
      const profile = url.searchParams.get('profile') === 'gemini' ? 'gemini' : 'claude';
      const refresh = url.searchParams.get('refresh') === '1';
      const provider = PROVIDERS[profile] || claudeProvider;
      const models = await provider.listModels(runners, { refresh });
      return sendJson(res, { profile, models, selected: settings.models[profile] || '' });
    }

    if (parts[0] === 'usage' && req.method === 'GET') {
      const profile = url.searchParams.get('profile') === 'gemini' ? 'gemini' : 'claude';
      const refresh = url.searchParams.get('refresh') === '1';
      return sendJson(res, await getUsage(profile, { refresh, runners }));
    }

    if (parts[0] === 'resolve-paths' && req.method === 'POST') {
      const items = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
      return sendJson(res, { paths: await resolveDroppedPaths(items) });
    }

    if (parts[0] !== 'sessions') throw httpError(404, 'Not found');

    if (parts.length === 1 && req.method === 'GET') {
      const [claudeList, geminiList] = await Promise.all([
        claudeProvider.listSessions(runners).catch(() => []),
        geminiProvider.listSessions(runners).catch(() => []),
      ]);
      const sessions = [...claudeList, ...geminiList].sort((a, b) => (b.lastModified || 0) - (a.lastModified || 0));
      for (const s of sessions) sessionProfiles.set(s.id, s.profile);
      return sendJson(res, { sessions });
    }

    if (parts[1] === 'new' && req.method === 'POST') {
      const cwd = String(body.cwd || '').trim();
      await assertDir(cwd);
      const id = randomUUID();
      const profile = body.profile === 'gemini' ? 'gemini' : 'claude';
      const resolved = path.resolve(cwd);
      newSessions.set(id, { cwd: resolved, profile });
      sessionProfiles.set(id, profile);
      return sendJson(res, { id, cwd: resolved, profile });
    }

    const rawId = parts[1];
    if (!UUID_RE.test(rawId || '')) throw httpError(400, 'Bad session id');
    const id = resolveId(rawId);
    const action = parts[2];

    if (action === 'messages' && req.method === 'GET') {
      const profile = await profileFor(id);
      const provider = PROVIDERS[profile] || claudeProvider;
      const isNew = newSessions.has(id);
      const history = isNew ? { messages: [], model: null } : await provider.getMessages(id);
      if (history.model) sessionHistoryModels.set(id, history.model);
      const cwd = await cwdFor(id).catch(() => null);
      const runner = runners.get(id);
      const model = sessionModels.has(id)
        ? sessionModels.get(id)
        : runner?.model != null
          ? runner.model
          : isNew
            ? settings.models[profile] || ''
            : history.model || settings.models[profile] || '';
      return sendJson(res, {
        cwd,
        profile,
        model,
        busy: !!runner?.busy,
        messages: history.messages,
      });
    }

    if (action === 'commands' && req.method === 'GET') {
      const cwd = await cwdFor(id);
      await assertDir(cwd);
      const provider = await providerFor(id);
      return sendJson(res, { commands: await provider.commandsFor(cwd, runners.get(id)) });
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
      const images = parseImages(body.images);
      if (!text && !images.length) throw httpError(400, 'Empty message');
      await (await runnerFor(id)).send(text, images);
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

    if (action === 'model') {
      const profile = await profileFor(id);
      const model = normalizeModel(body.model);
      sessionModels.set(id, model);
      settings.models[profile] = model;
      const runner = runners.get(id);
      if (runner && typeof runner.setModel === 'function') {
        await runner.setModel(model);
      } else {
        channelFor(id).emit({ kind: 'model', model });
      }
      return sendJson(res, { ok: true, model, profile });
    }

    if (action === 'delete') {
      // Stop anything still running for this session first, so it can't write the file again.
      killShell(channelFor(id));
      const runner = runners.get(id);
      if (runner) {
        runner.close();
        await Promise.race([runner.done, new Promise((r) => setTimeout(r, 3000))]);
      }
      const provider = await providerFor(id);
      const wasNew = newSessions.delete(id);
      try {
        await provider.deleteSession(id);
      } catch (err) {
        if (!wasNew) throw httpError(404, err.message || 'Session not found');
      }
      sessionProfiles.delete(id);
      sessionModels.delete(id);
      sessionHistoryModels.delete(id);
      channels.delete(id);
      return sendJson(res, { ok: true });
    }

    if (action === 'rename') {
      const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!title) throw httpError(400, 'Empty title');
      if (newSessions.has(id)) throw httpError(400, 'Send a first message before renaming this conversation');
      const provider = await providerFor(id);
      await provider.renameSession(id, title);
      return sendJson(res, { ok: true, title });
    }

    if (action === 'handoff') {
      if (newSessions.has(id)) throw httpError(400, 'Send a message before handing off this conversation');
      const sourceProfile = await profileFor(id);
      const targetProfile = body.target === 'claude' || body.target === 'gemini'
        ? body.target
        : sourceProfile === 'claude' ? 'gemini' : 'claude';
      const cwd = await cwdFor(id);
      await assertDir(cwd);
      const sourceProvider = PROVIDERS[sourceProfile] || claudeProvider;
      const history = await sourceProvider.getMessages(id);
      const prompt = await buildHandoffBrief({
        sessionId: id,
        sourceProfile,
        targetProfile,
        title: String(body.title || '').trim(),
        cwd,
        messages: history.messages,
      });
      const newId = randomUUID();
      const resolved = path.resolve(cwd);
      newSessions.set(newId, { cwd: resolved, profile: targetProfile });
      sessionProfiles.set(newId, targetProfile);
      return sendJson(res, { id: newId, cwd: resolved, profile: targetProfile, prompt });
    }

    if (action === 'fork') {
      if (newSessions.has(id)) throw httpError(400, 'Send a message before forking this conversation');
      const profile = await profileFor(id);
      const cwd = await cwdFor(id);
      await assertDir(cwd);
      const provider = PROVIDERS[profile] || claudeProvider;
      const baseTitle = String(body.title || '').trim();
      const forkTitle = baseTitle ? `${baseTitle} (fork)` : undefined;

      if (typeof provider.forkSession === 'function') {
        const { sessionId: newId } = await provider.forkSession(id, forkTitle);
        sessionProfiles.set(newId, profile);
        if (sessionModels.has(id)) sessionModels.set(newId, sessionModels.get(id));
        return sendJson(res, { mode: 'native', id: newId, cwd: path.resolve(cwd), profile, title: forkTitle || '' });
      }

      const history = await provider.getMessages(id);
      const prompt = await buildHandoffBrief({
        sessionId: id,
        sourceProfile: profile,
        targetProfile: profile,
        title: baseTitle,
        cwd,
        messages: history.messages,
      });
      const newId = randomUUID();
      const resolved = path.resolve(cwd);
      newSessions.set(newId, { cwd: resolved, profile });
      sessionProfiles.set(newId, profile);
      return sendJson(res, { mode: 'brief', id: newId, cwd: resolved, profile, title: forkTitle || 'Forked session', prompt });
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
      if (!authorized(req, url)) throw httpError(401, 'Missing or wrong access token. Open the link printed by agent-web.');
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

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // the API's per-image limit

// Validates pasted images: [{ mediaType, data (base64) }].
function parseImages(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_IMAGES) throw httpError(400, `At most ${MAX_IMAGES} images per message`);
  return value.map((img, i) => {
    const mediaType = String(img?.mediaType || '');
    const data = String(img?.data || '');
    if (!IMAGE_TYPES.has(mediaType)) throw httpError(400, `Image ${i + 1}: unsupported type ${mediaType || '(none)'}`);
    if (!data || !/^[A-Za-z0-9+/]+=*$/.test(data)) throw httpError(400, `Image ${i + 1}: not valid base64`);
    if ((data.length * 3) / 4 > MAX_IMAGE_BYTES) throw httpError(400, `Image ${i + 1} is larger than 5 MB`);
    return { mediaType, data };
  });
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function assertDir(dir) {
  const info = await stat(dir || '.').catch(() => null);
  if (!dir || !info?.isDirectory()) throw httpError(400, `Folder not found: ${dir}`);
}

async function readJson(req, limit = 1_000_000) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
    throw httpError(415, 'Expected application/json');
  }
  // Collect raw bytes and decode once, so multi-byte characters split across
  // chunks (e.g. Chinese text) aren't corrupted.
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, 'Request too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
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
