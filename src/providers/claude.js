import { query, listSessions, getSessionMessages, getSessionInfo, deleteSession, renameSession, forkSession } from '@anthropic-ai/claude-agent-sdk';
import os from 'node:os';
import { Runner } from '../runner.js';
import { commandsFor } from '../commands.js';

const MODELS_CACHE_MS = 10 * 60 * 1000;
const MODELS_PROBE_TIMEOUT_MS = 15 * 1000;
const FALLBACK_MODELS = [
  { value: '', resolvedModel: '', displayName: 'Default', description: 'Claude Code default model' },
  { value: 'opus', resolvedModel: '', displayName: 'Opus', description: '' },
  { value: 'sonnet', resolvedModel: '', displayName: 'Sonnet', description: '' },
  { value: 'haiku', resolvedModel: '', displayName: 'Haiku', description: '' },
];

let modelsCache = null; // { at, models }
let modelsInflight = null;

function formatClaudeModels(raw) {
  if (!Array.isArray(raw) || !raw.length) return FALLBACK_MODELS;
  const out = [];
  for (const m of raw) {
    if (!m?.value) continue;
    const isDefault = m.value === 'default';
    let displayName = m.displayName || m.value;
    if (isDefault) {
      const hint = String(m.description || '').split('·')[0].trim();
      displayName = hint ? `Default (${hint})` : 'Default';
    }
    out.push({
      value: isDefault ? '' : m.value,
      resolvedModel: m.resolvedModel || (isDefault ? '' : m.value),
      displayName,
      description: m.description || '',
    });
  }
  return out.length ? out : FALLBACK_MODELS;
}

async function fetchClaudeModels(runners) {
  const active = runners ? [...runners.values()].find((r) => r.profile === 'claude' && !r.closed && r.query) : null;
  if (active) {
    try {
      const res = await active.query.supportedModels();
      if (Array.isArray(res) && res.length) return formatClaudeModels(res);
    } catch {
      // Fall through to standalone probe.
    }
  }

  const idle = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
  const q = query({
    prompt: idle,
    options: { cwd: os.homedir(), systemPrompt: { type: 'preset', preset: 'claude_code' } },
  });
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out listing Claude models')), MODELS_PROBE_TIMEOUT_MS);
    });
    const res = await Promise.race([q.supportedModels(), timeout]);
    return formatClaudeModels(res);
  } catch {
    return FALLBACK_MODELS;
  } finally {
    clearTimeout(timer);
    q.close();
  }
}

// Claude Code provider backed by the local @anthropic-ai/claude-agent-sdk and
// the user's signed-in Claude CLI session (~/.claude/projects).
export const claudeProvider = {
  id: 'claude',

  status() {
    return { available: true, defaultModel: '' };
  },

  async listModels(runners, { refresh = false } = {}) {
    if (!refresh && modelsCache && Date.now() - modelsCache.at < MODELS_CACHE_MS) {
      return modelsCache.models;
    }
    if (!modelsInflight) {
      modelsInflight = fetchClaudeModels(runners)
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
    const hit = modelsCache.models.find((m) => m.value === model || m.resolvedModel === model);
    return hit ? (hit.value || '') : null;
  },

  async listSessions(runners) {
    const sessions = await listSessions({ limit: 500 });
    return sessions.map((s) => ({
      id: s.sessionId,
      title: s.customTitle || s.summary,
      cwd: s.cwd,
      lastModified: s.lastModified,
      busy: !!runners.get(s.sessionId)?.busy,
      profile: 'claude',
    }));
  },

  async hasSession(id) {
    const info = await getSessionInfo(id).catch(() => null);
    return !!info?.cwd;
  },

  async getCwd(id) {
    const info = await getSessionInfo(id);
    return info?.cwd || null;
  },

  async getMessages(id) {
    const messages = await getSessionMessages(id);
    let lastModel = null;
    for (const m of messages) {
      if (m.type === 'assistant' && m.message?.model) lastModel = m.message.model;
    }
    return {
      model: lastModel,
      messages: messages.map((m) => ({
        type: m.type,
        uuid: m.uuid,
        message: m.message,
        parent_tool_use_id: m.parent_tool_use_id,
      })),
    };
  },

  async deleteSession(id) {
    await deleteSession(id);
  },

  async renameSession(id, title) {
    await renameSession(id, title);
  },

  async forkSession(id, title) {
    const opts = title ? { title } : undefined;
    return forkSession(id, opts);
  },

  async commandsFor(cwd, runner) {
    return commandsFor(cwd, runner);
  },

  createRunner({ sessionId, cwd, isNew, model, channel, settings, onClose }) {
    return new Runner({ sessionId, cwd, isNew, model, channel, settings, onClose });
  },
};
