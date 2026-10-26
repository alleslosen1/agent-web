import { query } from '@anthropic-ai/claude-agent-sdk';
import path from 'node:path';

// Slash commands and skills differ per folder (project commands, plugins), so
// they are cached per folder. Reading them needs a Claude Code process; when no
// session is running there, a short-lived one is started and closed again.
// Listing makes no API calls.
const CACHE_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 30 * 1000;
const cache = new Map(); // folder -> { at, commands }
const inflight = new Map();
const terminalOnly = new Set(); // learned from session init messages

const key = (cwd) => path.resolve(cwd).toLowerCase();

function normalize(list) {
  return (list || [])
    .filter((c) => c?.name && !c.name.startsWith('__') && !terminalOnly.has(c.name))
    .map((c) => ({
      name: c.name,
      description: c.description || '',
      argumentHint: c.argumentHint || '',
      aliases: c.aliases || [],
      builtin: !!c.builtin,
    }));
}

export function storeCommands(cwd, list) {
  const commands = normalize(list);
  cache.set(key(cwd), { at: Date.now(), commands });
  return commands;
}

export function learnTerminalOnly(names) {
  for (const name of names || []) terminalOnly.add(name);
}

async function probe(cwd) {
  // A prompt that never yields: the process starts and answers control
  // requests, but no message is ever sent to the model.
  const idle = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
  const q = query({ prompt: idle, options: { cwd, systemPrompt: { type: 'preset', preset: 'claude_code' } } });
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out reading slash commands')), PROBE_TIMEOUT_MS);
    });
    return await Promise.race([q.supportedCommands(), timeout]);
  } finally {
    clearTimeout(timer);
    q.close();
  }
}

export async function commandsFor(cwd, runner) {
  if (runner && !runner.closed) return storeCommands(cwd, await runner.query.supportedCommands());
  const k = key(cwd);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.commands;
  if (!inflight.has(k)) {
    inflight.set(
      k,
      probe(cwd)
        .then((list) => storeCommands(cwd, list))
        .finally(() => inflight.delete(k)),
    );
  }
  return inflight.get(k);
}
