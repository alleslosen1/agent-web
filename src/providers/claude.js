import { listSessions, getSessionMessages, getSessionInfo, deleteSession, renameSession, forkSession } from '@anthropic-ai/claude-agent-sdk';
import { Runner } from '../runner.js';
import { commandsFor } from '../commands.js';

// Claude Code provider backed by the local @anthropic-ai/claude-agent-sdk and
// the user's signed-in Claude CLI session (~/.claude/projects).
export const claudeProvider = {
  id: 'claude',

  status() {
    return { available: true };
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
    return {
      model: null,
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

  createRunner({ sessionId, cwd, isNew, channel, settings, onClose }) {
    return new Runner({ sessionId, cwd, isNew, channel, settings, onClose });
  },
};
