#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { startServer } from '../src/server.js';

const args = process.argv.slice(2);

function flag(name) {
  return args.includes(name);
}

function option(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

if (flag('--help') || flag('-h')) {
  console.log(`Usage: agent-web [--port <n>] [--no-open]

Starts a local web UI for your Claude Code and Antigravity (Gemini) sessions at http://127.0.0.1:<port>.

  --port <n>   Port to listen on (default 7878)
  --no-open    Don't open the browser automatically

Environment:
  AGENT_WEB_SHELL   Shell used for "!" commands (default: Git Bash if found, else cmd.exe)
  AGENT_WEB_AGY     Path to the agy CLI binary (default: agy)
  AGY_MODEL         Override model for the Gemini tab (default: agy CLI default)`);
  process.exit(0);
}

const port = Number(option('--port', process.env.AGENT_WEB_PORT || process.env.CLAUDE_WEB_PORT || 7878));
const { url } = await startServer({ port });

console.log(`agent-web is running.\n\n  ${url}\n\nThe link includes an access token; keep it private. Press Ctrl+C to stop.`);

if (!flag('--no-open')) {
  // `start` needs an empty title argument before the URL.
  spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
}
