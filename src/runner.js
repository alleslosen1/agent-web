import { query } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { storeCommands, learnTerminalOnly } from './commands.js';
import { recordClaudeRateLimit } from './usage.js';

const IDLE_TIMEOUT_MS = 30 * 60 * 1000;

// An async-iterable queue of user messages; the SDK reads from it for the
// whole life of the session, so follow-up messages reuse the same process.
class InputQueue {
  constructor() {
    this.items = [];
    this.waiting = null;
    this.ended = false;
  }

  push(item) {
    if (this.waiting) {
      this.waiting({ value: item, done: false });
      this.waiting = null;
    } else {
      this.items.push(item);
    }
  }

  end() {
    this.ended = true;
    if (this.waiting) this.waiting({ value: undefined, done: true });
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

// One running Claude Code process for one session, driven from the web UI.
export class Runner {
  constructor({ sessionId, cwd, isNew, model, channel, settings, onClose }) {
    this.sessionId = sessionId;
    this.profile = 'claude';
    this.cwd = cwd;
    this.model = model || null;
    this.channel = channel;
    this.settings = settings;
    this.onClose = onClose;
    this.busy = false;
    this.pending = new Map();
    this.queue = new InputQueue();
    this.idleTimer = null;

    this.query = query({
      prompt: this.queue,
      options: {
        cwd,
        ...(isNew ? { sessionId } : { resume: sessionId }),
        ...(this.model ? { model: this.model } : {}),
        includePartialMessages: true,
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        canUseTool: (toolName, input, opts) => this.askPermission(toolName, input, opts),
      },
    });
    this.done = this.pump();
  }

  async pump() {
    try {
      for await (const msg of this.query) {
        if (msg.type === 'system' && msg.subtype === 'init') {
          learnTerminalOnly(msg.terminal_slash_commands);
          if (msg.model) {
            this.model = msg.model;
            this.channel.emit({ kind: 'model', model: this.model });
          }
        }
        if (msg.type === 'system' && msg.subtype === 'commands_changed') storeCommands(this.cwd, msg.commands);
        if (msg.type === 'assistant' && msg.message?.model && msg.message.model !== this.model) {
          this.model = msg.message.model;
          this.channel.emit({ kind: 'model', model: this.model });
        }
        if (msg.type === 'rate_limit_event') recordClaudeRateLimit(msg.rate_limit_info);
        this.channel.emit({ kind: 'sdk', msg });
        if (msg.type === 'result') {
          this.setBusy(false);
          this.channel.clearBacklog();
          this.armIdleTimer();
        }
      }
    } catch (err) {
      this.channel.emit({ kind: 'error', message: err?.message || String(err) });
    } finally {
      this.close();
    }
  }

  // images: [{ mediaType, data (base64) }], sent ahead of the text like the terminal does.
  send(text, images = []) {
    const uuid = randomUUID();
    const content = images.length
      ? [
          ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })),
          ...(text ? [{ type: 'text', text }] : []),
        ]
      : text;
    this.channel.emit({ kind: 'user', uuid, content });
    this.setBusy(true);
    clearTimeout(this.idleTimer);
    this.queue.push({
      type: 'user',
      uuid,
      session_id: this.sessionId,
      message: { role: 'user', content },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
    });
  }

  async setModel(model) {
    const next = model && model !== 'default' ? model : undefined;
    await this.query.setModel(next);
    this.model = next || null;
    this.channel.emit({ kind: 'model', model: this.model || '' });
  }

  async interrupt() {
    if (this.busy) await this.query.interrupt();
  }

  askPermission(toolName, input, opts) {
    // AskUserQuestion always needs the person's answers, even with auto-allow on.
    if (this.settings.autoAllow && toolName !== 'AskUserQuestion') {
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    const id = randomUUID();
    return new Promise((resolve) => {
      this.pending.set(id, { resolve, input, suggestions: opts.suggestions });
      opts.signal?.addEventListener('abort', () =>
        this.resolvePermission(id, { decision: 'deny', message: 'Request was cancelled' }),
      );
      this.channel.emit({
        kind: 'permission',
        id,
        toolName,
        input,
        title: opts.title,
        description: opts.description,
        decisionReason: opts.decisionReason,
        canAlwaysAllow: !opts.suppressAlwaysAllowRule && !!opts.suggestions?.length,
      });
    });
  }

  resolvePermission(id, { decision, answers, message }) {
    const req = this.pending.get(id);
    if (!req) return false;
    this.pending.delete(id);
    if (decision === 'deny') {
      req.resolve({ behavior: 'deny', message: message || 'The user denied this from the web UI.' });
    } else {
      req.resolve({
        behavior: 'allow',
        updatedInput: answers ? { ...req.input, answers } : req.input,
        ...(decision === 'always' && req.suggestions ? { updatedPermissions: req.suggestions } : {}),
      });
    }
    this.channel.emit({ kind: 'permission_done', id });
    return true;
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
    for (const id of [...this.pending.keys()]) this.resolvePermission(id, { decision: 'deny' });
    this.queue.end();
    this.query.close();
    if (this.busy) this.setBusy(false);
    this.channel.clearBacklog();
    this.onClose(this);
  }
}
