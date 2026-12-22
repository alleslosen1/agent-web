import { spawn, execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir, stat, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;

const AGY_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const DB_PATH = path.join(AGY_DIR, 'conversation_summaries.db');
const CONVERSATIONS_DIR = path.join(AGY_DIR, 'conversations');
const BRAIN_DIR = path.join(AGY_DIR, 'brain');
const WEB_DIR = path.join(os.homedir(), '.agent-web');
const TITLES_FILE = path.join(WEB_DIR, 'agy-titles.json');
const IMAGE_DIR = path.join(os.tmpdir(), 'agent-web-images');

const AGY_BIN = process.env.AGENT_WEB_AGY || process.env.CLAUDE_WEB_AGY || 'agy';
const AGY_MODEL = process.env.AGY_MODEL || process.env.GEMINI_MODEL || '';
const AGY_EFFORT = process.env.AGY_EFFORT || '';
const MODELS_CACHE_MS = 10 * 60 * 1000;
const DEFAULT_AGY_OPTION = {
  value: '',
  resolvedModel: '',
  displayName: 'Default (agy)',
  description: 'Use agy CLI default model',
};

let modelsCache = null; // { at, models }
let modelsInflight = null;

async function fetchAgyModels() {
  if (!isAgyAvailable()) return [DEFAULT_AGY_OPTION];
  try {
    const { stdout } = await execFileAsync(AGY_BIN, ['models'], { windowsHide: true, timeout: 15000 });
    const parsed = [];
    const seen = new Set();
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.includes('\t') ? line.split('\t') : line.split(/\s{2,}/);
      const value = (parts[0] || '').trim();
      const displayName = (parts.slice(1).join(' ') || value).trim();
      if (!value || seen.has(value) || /\s/.test(value)) continue;
      seen.add(value);
      parsed.push({ value, resolvedModel: value, displayName, description: value });
    }
    return [DEFAULT_AGY_OPTION, ...parsed];
  } catch {
    return [DEFAULT_AGY_OPTION];
  }
}

// ---------- Availability & metadata helpers ----------

let cachedAvailable = null;

function isAgyAvailable() {
  if (cachedAvailable !== null) return cachedAvailable;
  try {
    execFileSync(AGY_BIN, ['--help'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    cachedAvailable = true;
  } catch {
    cachedAvailable = false;
  }
  return cachedAvailable;
}

let sqliteMod = undefined; // undefined = untested, null = unavailable
async function getSqlite() {
  if (sqliteMod !== undefined) return sqliteMod;
  try {
    sqliteMod = await import('node:sqlite');
  } catch {
    sqliteMod = null;
  }
  return sqliteMod;
}

async function queryDb(sql, params = []) {
  if (!existsSync(DB_PATH)) return null;
  const mod = await getSqlite();
  if (!mod?.DatabaseSync) return null;
  const db = new mod.DatabaseSync(DB_PATH, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

let titlesCache = null;

async function loadTitles() {
  if (!titlesCache) {
    try {
      titlesCache = JSON.parse(await readFile(TITLES_FILE, 'utf8'));
    } catch {
      titlesCache = {};
    }
  }
  return titlesCache;
}

async function saveTitles() {
  await mkdir(WEB_DIR, { recursive: true });
  await writeFile(TITLES_FILE, JSON.stringify(titlesCache, null, 2));
}

function parseWorkspaceUri(raw) {
  try {
    const arr = JSON.parse(raw || '[]');
    if (Array.isArray(arr) && arr[0]) {
      return arr[0].startsWith('file://') ? fileURLToPath(arr[0]) : arr[0];
    }
  } catch {
    // Ignore malformed URI lists.
  }
  return '';
}

function parseTimestamp(str) {
  if (!str || str.startsWith('0001-')) return 0;
  const iso = String(str).replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

// Fallback when node:sqlite isn't available: parse `agy conversations list`.
async function listViaCli(runners, titles) {
  try {
    const { stdout } = await execFileAsync(AGY_BIN, ['conversations', 'list', '--limit', '0', '--sort', 'age'], {
      windowsHide: true,
      timeout: 15000,
    });
    const out = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.match(/^([0-9a-f-]{36})\s+\S+\s+\S+\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+\S+\s+(.*)$/i);
      if (!m) continue;
      const [, id, modStr, rawTitle] = m;
      const title = titles[id] || (rawTitle.trim() === '(untitled)' ? '' : rawTitle.trim());
      out.push({
        id,
        title: title || id,
        cwd: os.homedir(),
        lastModified: Date.parse(modStr.replace(' ', 'T')) || Date.now(),
        busy: !!runners.get(id)?.busy,
        profile: 'gemini',
      });
    }
    return out;
  } catch {
    return [];
  }
}

// ---------- Transcript parsing (saved history) ----------

function unwrapUserRequest(content) {
  const text = String(content || '');
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match) return match[1].trim();
  if (text.trim().startsWith('<SYSTEM_MESSAGE>')) return '';
  return text.trim();
}

function parseArgValue(v) {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function parseToolArgs(args) {
  if (!args || typeof args !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) out[k] = parseArgValue(v);
  return out;
}

function parseTranscript(raw) {
  const messages = [];
  const pendingTools = []; // FIFO queue of tool_use_ids awaiting tool output steps
  let lastModel = null;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    const uuid = `agy-${step.step_index ?? messages.length}`;

    if (step.type === 'USER_INPUT') {
      pendingTools.length = 0;
      const text = unwrapUserRequest(step.content);
      if (text) {
        messages.push({ type: 'user', uuid, message: { role: 'user', content: text }, parent_tool_use_id: null });
      }
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (step.model) lastModel = step.model;
      const blocks = [];
      if (step.thinking?.trim()) blocks.push({ type: 'thinking', thinking: step.thinking.trim() });
      if (step.content?.trim()) blocks.push({ type: 'text', text: step.content });
      for (const [idx, tc] of (step.tool_calls || []).entries()) {
        const toolId = `agy-${step.step_index}-t${idx}`;
        pendingTools.push(toolId);
        blocks.push({ type: 'tool_use', id: toolId, name: tc.name || 'tool', input: parseToolArgs(tc.args) });
      }
      if (blocks.length) {
        messages.push({ type: 'assistant', uuid, message: { role: 'assistant', content: blocks }, parent_tool_use_id: null });
      }
      continue;
    }

    // Tool result steps directly follow PLANNER_RESPONSE in the same order as tool_calls.
    if (pendingTools.length > 0 && step.content != null) {
      const toolId = pendingTools.shift();
      messages.push({
        type: 'user',
        uuid,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: toolId, content: String(step.content), is_error: step.status === 'ERROR' }],
        },
        parent_tool_use_id: null,
      });
    }
  }

  return { messages, model: lastModel };
}

// ---------- Skills / slash commands scanner ----------

async function scanSkillsDir(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const raw = await readFile(path.join(dir, e.name, 'SKILL.md'), 'utf8').catch(() => '');
    if (!raw) continue;
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) continue;
    if (/disable-slash-command:\s*true/i.test(fm[1])) continue;
    const name = fm[1].match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '') || e.name;
    const desc = fm[1].match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '') || '';
    out.push({ name, description: desc, argumentHint: '', aliases: [], builtin: false });
  }
  return out;
}

const BUILTIN_AGY_COMMANDS = [
  { name: 'compact', description: 'Compact conversation history to free up context', argumentHint: '', aliases: [], builtin: true },
  { name: 'plan', description: 'Plan before executing', argumentHint: '[task]', aliases: [], builtin: true },
  { name: 'grill-me', description: 'Align on a plan through interactive questions', argumentHint: '', aliases: [], builtin: true },
  { name: 'boost', description: 'Deep thinking and rigorous verification', argumentHint: '[task]', aliases: [], builtin: true },
];

// ---------- Image persistence for pasted screenshots ----------

const EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

async function saveImages(images, prefix) {
  if (!images.length) return [];
  await mkdir(IMAGE_DIR, { recursive: true });
  const paths = [];
  for (const [i, img] of images.entries()) {
    const ext = EXT_BY_MIME[img.mediaType] || 'png';
    const filePath = path.join(IMAGE_DIR, `${prefix}-${i + 1}.${ext}`);
    await writeFile(filePath, Buffer.from(img.data, 'base64'));
    paths.push(filePath);
  }
  return paths;
}

// ---------- Live AgyRunner (persistent stream-json process) ----------

export class AgyRunner {
  constructor({ sessionId, cwd, isNew, model, channel, settings, onSessionId, onClose }) {
    this.sessionId = sessionId;
    this.profile = 'gemini';
    this.cwd = cwd;
    this.isNew = isNew;
    this.channel = channel;
    this.settings = settings;
    this.onSessionId = onSessionId;
    this.onClose = onClose;

    this.model = model || null;
    this.pendingModelChange = false;
    this.busy = false;
    this.closed = false;
    this.interrupted = false;
    this.turn = 0;
    this.idleTimer = null;
    this.stderr = '';

    // Per-turn streaming state for translating agy step_update events into the UI's event shape.
    this.liveBlocks = new Map(); // step_index -> { textIdx, thinkingIdx, text, thinking }
    this.nextBlockIdx = 0;
    this.emittedTools = new Set(); // toolId -> already emitted tool_use card
    this.emittedText = false;

    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      ...(settings.autoAllow ? ['--dangerously-skip-permissions'] : ['--sandbox']),
      ...(!isNew ? ['--resume', sessionId] : []),
      ...(this.model ? ['--model', this.model] : []),
      ...(AGY_EFFORT ? ['--effort', AGY_EFFORT] : []),
    ];

    this.child = spawn(AGY_BIN, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.done = this.pump();
  }

  async pump() {
    let buf = '';
    this.child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-4000);
    });
    this.child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        this.handleAgyEvent(ev);
      }
    });

    await new Promise((resolve) => {
      this.child.once('error', (err) => {
        if (!this.closed) this.channel.emit({ kind: 'error', message: `Couldn't start agy: ${err.message}` });
        resolve();
      });
      this.child.once('exit', (code) => {
        if (this.busy && !this.interrupted && !this.closed) {
          const detail = this.stderr.trim().split(/\r?\n/).slice(-3).join(' | ');
          this.channel.emit({
            kind: 'error',
            message: detail ? `agy exited (${code}): ${detail}` : `agy exited unexpectedly (code ${code})`,
          });
        }
        resolve();
      });
    });

    this.close();
  }

  emitSdk(msg) {
    this.channel.emit({ kind: 'sdk', msg });
  }

  resetTurnState() {
    this.liveBlocks.clear();
    this.nextBlockIdx = 0;
    this.emittedTools.clear();
    this.emittedText = false;
  }

  handleAgyEvent(ev) {
    if (ev.event === 'init') {
      const realId = ev.conversation_id;
      if (ev.init?.model) this.model = ev.init.model;
      if (realId && realId !== this.sessionId) {
        const oldId = this.sessionId;
        this.sessionId = realId;
        this.onSessionId?.(oldId, realId);
        this.channel.emit({ kind: 'session_id', id: realId, model: this.model });
      } else if (this.model) {
        this.channel.emit({ kind: 'model', model: this.model });
      }
      return;
    }

    if (ev.event === 'step_update' && ev.step_update) {
      this.handleStepUpdate(ev.step_update);
      return;
    }

    if (ev.event === 'result' && ev.result) {
      const r = ev.result;
      this.flushAllLive();
      if (r.status === 'SUCCESS' && r.response?.trim() && !this.emittedText) {
        this.emittedText = true;
        this.emitSdk({
          type: 'assistant',
          uuid: `agy-t${this.turn}-final`,
          message: { role: 'assistant', content: [{ type: 'text', text: r.response }] },
          parent_tool_use_id: null,
        });
      }
      const ok = r.status === 'SUCCESS';
      this.emitSdk({
        type: 'result',
        subtype: ok ? 'success' : String(r.status || 'error').toLowerCase(),
        is_error: !ok,
        duration_ms: Math.round((r.duration_seconds || 0) * 1000),
        result: r.response || '',
        errors: r.error ? [r.error] : undefined,
      });
      this.resetTurnState();
      this.setBusy(false);
      this.channel.clearBacklog();
      if (this.pendingModelChange) {
        // Restart agy on the next turn so the new --model flag takes effect.
        this.close();
      } else {
        this.armIdleTimer();
      }
    }
  }

  handleStepUpdate(u) {
    const stepIdx = u.step_index ?? 0;

    if (u.step_type === 'agent_response') {
      let entry = this.liveBlocks.get(stepIdx);
      if (!entry) {
        entry = { textIdx: null, thinkingIdx: null, text: '', thinking: '' };
        this.liveBlocks.set(stepIdx, entry);
      }

      const thoughtDelta = u.thinking_delta ?? u.thought_delta ?? '';
      if (thoughtDelta) {
        if (entry.thinkingIdx === null) {
          entry.thinkingIdx = this.nextBlockIdx++;
          this.emitSdk({
            type: 'stream_event',
            event: { type: 'content_block_start', index: entry.thinkingIdx, content_block: { type: 'thinking', thinking: '' } },
          });
        }
        entry.thinking += thoughtDelta;
        this.emitSdk({
          type: 'stream_event',
          event: { type: 'content_block_delta', index: entry.thinkingIdx, delta: { type: 'thinking_delta', thinking: thoughtDelta } },
        });
      }

      if (u.text_delta) {
        if (entry.textIdx === null) {
          entry.textIdx = this.nextBlockIdx++;
          this.emitSdk({
            type: 'stream_event',
            event: { type: 'content_block_start', index: entry.textIdx, content_block: { type: 'text', text: '' } },
          });
        }
        entry.text += u.text_delta;
        this.emitSdk({
          type: 'stream_event',
          event: { type: 'content_block_delta', index: entry.textIdx, delta: { type: 'text_delta', text: u.text_delta } },
        });
      }

      if (u.state === 'DONE') {
        if (!entry.thinking && u.thinking) entry.thinking = u.thinking;
        if (!entry.text && u.text) entry.text = u.text;
        this.flushStep(stepIdx);
      }
      return;
    }

    if (u.step_type === 'tool') {
      const toolId = `agy-t${this.turn}-s${stepIdx}`;
      const name = u.tool_name || u.tool_info?.name || 'tool';
      const input = u.tool_info?.parameters || {};

      if (!this.emittedTools.has(toolId)) {
        this.emittedTools.add(toolId);
        this.emitSdk({
          type: 'assistant',
          uuid: `${toolId}-call`,
          message: { role: 'assistant', content: [{ type: 'tool_use', id: toolId, name, input }] },
          parent_tool_use_id: null,
        });
      }

      if (u.state === 'DONE' || u.state === 'ERROR' || u.state === 'FAILED') {
        const isErr = u.state === 'ERROR' || u.state === 'FAILED' || !!u.tool_info?.error;
        const output = u.tool_info?.output ?? u.tool_info?.error ?? '';
        this.emitSdk({
          type: 'user',
          uuid: `${toolId}-res`,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: toolId, content: String(output), is_error: isErr }],
          },
          parent_tool_use_id: null,
        });
      }
    }
  }

  flushStep(stepIdx) {
    const entry = this.liveBlocks.get(stepIdx);
    if (!entry) return;
    this.liveBlocks.delete(stepIdx);
    const blocks = [];
    if (entry.thinking.trim()) blocks.push({ type: 'thinking', thinking: entry.thinking.trim() });
    if (entry.text.trim()) {
      this.emittedText = true;
      blocks.push({ type: 'text', text: entry.text });
    }
    if (blocks.length) {
      this.emitSdk({
        type: 'assistant',
        uuid: `agy-t${this.turn}-s${stepIdx}-msg`,
        message: { role: 'assistant', content: blocks },
        parent_tool_use_id: null,
      });
    }
  }

  flushAllLive() {
    for (const stepIdx of [...this.liveBlocks.keys()]) this.flushStep(stepIdx);
  }

  async send(text, images = []) {
    const uuid = randomUUID();
    const uiContent = images.length
      ? [
          ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })),
          ...(text ? [{ type: 'text', text }] : []),
        ]
      : text;
    this.channel.emit({ kind: 'user', uuid, content: uiContent });
    this.setBusy(true);
    clearTimeout(this.idleTimer);
    this.turn++;
    this.resetTurnState();

    let prompt = text;
    if (images.length) {
      const files = await saveImages(images, uuid);
      const header = files.map((f, i) => `[Attached image #${i + 1}: ${f} — inspect with read_file]`).join('\n');
      prompt = text ? `${header}\n\n${text}` : `${header}\n\nPlease inspect the attached image(s).`;
    }

    if (this.closed || !this.child.stdin.writable) {
      this.channel.emit({ kind: 'error', message: 'agy process is not running.' });
      this.setBusy(false);
      return;
    }
    const payload = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
    this.child.stdin.write(payload);
  }

  async setModel(model) {
    const next = model || null;
    this.model = next;
    this.channel.emit({ kind: 'model', model: next || '' });
    if (!this.busy) {
      // agy only reads --model at launch; closing now lets the next send() respawn with --resume + --model.
      this.close();
    } else {
      this.pendingModelChange = true;
    }
  }

  async interrupt() {
    if (!this.busy) return;
    this.interrupted = true;
    this.flushAllLive();
    this.emitSdk({
      type: 'result',
      subtype: 'interrupted',
      is_error: true,
      errors: ['Interrupted by user'],
    });
    this.setBusy(false);
    this.channel.clearBacklog();
    this.close();
  }

  resolvePermission() {
    return false;
  }

  setBusy(busy) {
    this.busy = busy;
    this.channel.emit({ kind: 'status', busy });
  }

  armIdleTimer() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), IDLE_TIMEOUT_MS);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    try {
      this.child.stdin.end();
    } catch {}
    try {
      this.child.kill();
    } catch {}
    if (this.busy) this.setBusy(false);
    this.channel.clearBacklog();
    this.onClose(this);
  }
}

// ---------- Exported Provider ----------

export const geminiProvider = {
  id: 'gemini',

  status() {
    return {
      available: isAgyAvailable(),
      model: AGY_MODEL || 'agy default',
      defaultModel: AGY_MODEL || '',
      mode: 'agy',
    };
  },

  async listModels(_runners, { refresh = false } = {}) {
    if (!refresh && modelsCache && Date.now() - modelsCache.at < MODELS_CACHE_MS) {
      return modelsCache.models;
    }
    if (!modelsInflight) {
      modelsInflight = fetchAgyModels()
        .then((models) => {
          modelsCache = { at: Date.now(), models };
          return models;
        })
        .finally(() => {
          modelsInflight = null;
        });
    }
    return modelsInflight;
  },

  resolveCachedModel(model) {
    if (!model || !modelsCache) return null;
    const hit = modelsCache.models.find(
      (m) => m.value === model || m.resolvedModel === model || m.displayName.toLowerCase() === String(model).toLowerCase(),
    );
    return hit ? hit.value : null;
  },

  async listSessions(runners) {
    const titles = await loadTitles();
    const rows = await queryDb(
      `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris
       FROM conversation_summaries
       WHERE parent_conversation_id = '' AND killed = 0 AND (step_count > 0 OR title != '')
       ORDER BY last_modified_time DESC
       LIMIT 500`,
    );
    if (!rows) return listViaCli(runners, titles);

    const sessions = [];
    for (const r of rows) {
      // `agy conversations clean` deletes conversations/<id>.db but can leave stale
      // rows in conversation_summaries.db; skip rows whose .db file is already gone.
      if (!existsSync(path.join(CONVERSATIONS_DIR, `${r.conversation_id}.db`))) continue;
      let lastModified = parseTimestamp(r.last_modified_time);
      if (!lastModified) {
        const st = await stat(path.join(BRAIN_DIR, r.conversation_id)).catch(() => null);
        lastModified = st?.mtimeMs || 0;
      }
      sessions.push({
        id: r.conversation_id,
        title: titles[r.conversation_id] || r.title || r.preview || '(untitled)',
        cwd: parseWorkspaceUri(r.workspace_uris) || os.homedir(),
        lastModified,
        busy: !!runners.get(r.conversation_id)?.busy,
        profile: 'gemini',
      });
    }
    return sessions;
  },

  async hasSession(id) {
    return existsSync(path.join(CONVERSATIONS_DIR, `${id}.db`));
  },

  async getCwd(id) {
    const rows = await queryDb('SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1', [id]);
    const cwd = rows?.[0] ? parseWorkspaceUri(rows[0].workspace_uris) : '';
    return cwd || (existsSync(path.join(CONVERSATIONS_DIR, `${id}.db`)) ? os.homedir() : null);
  },

  async getMessages(id) {
    const file = path.join(BRAIN_DIR, id, '.system_generated', 'logs', 'transcript.jsonl');
    const raw = await readFile(file, 'utf8').catch(() => '');
    if (!raw) return { messages: [], model: null };
    return parseTranscript(raw);
  },

  async deleteSession(id) {
    const dbFile = path.join(CONVERSATIONS_DIR, `${id}.db`);
    if (existsSync(dbFile)) {
      try {
        await execFileAsync(AGY_BIN, ['conversations', 'clean', '--yes', id], { windowsHide: true, timeout: 15000 });
      } catch (err) {
        // Ignore if agy already removed it; otherwise surface the real error.
        if (existsSync(dbFile)) throw err;
      }
    }
    await rm(path.join(BRAIN_DIR, id), { recursive: true, force: true }).catch(() => {});
    const titles = await loadTitles();
    if (id in titles) {
      delete titles[id];
      await saveTitles();
    }
  },

  async renameSession(id, title) {
    const titles = await loadTitles();
    titles[id] = title;
    await saveTitles();
  },

  async commandsFor(cwd) {
    const dirs = [
      path.join(AGY_DIR, 'builtin', 'skills'),
      path.join(os.homedir(), '.agents', 'skills'),
      path.join(cwd, '.agents', 'skills'),
    ];
    const found = await Promise.all(dirs.map(scanSkillsDir));
    const byName = new Map();
    for (const c of BUILTIN_AGY_COMMANDS) byName.set(c.name, c);
    for (const list of found) {
      for (const c of list) byName.set(c.name, c);
    }
    return [...byName.values()];
  },

  createRunner(opts) {
    return new AgyRunner(opts);
  },
};
