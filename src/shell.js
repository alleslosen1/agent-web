import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Finds Git Bash from the git.exe on PATH. The bash.exe in System32 is WSL's,
// which runs in a different filesystem, so it is deliberately not used.
function findGitBash() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!existsSync(path.join(dir, 'git.exe'))) continue;
    const bash = path.join(dir, '..', 'bin', 'bash.exe');
    if (existsSync(bash)) return path.resolve(bash);
  }
  return null;
}

function resolveShell() {
  const configured = process.env.AGENT_WEB_SHELL || process.env.CLAUDE_WEB_SHELL;
  if (configured) {
    const name = path.basename(configured).toLowerCase();
    if (name.startsWith('cmd')) return { name: 'cmd', build: (c) => [c, [], { shell: true }] };
    if (name.startsWith('powershell') || name.startsWith('pwsh')) {
      return { name, build: (c) => [configured, ['-NoProfile', '-Command', c], {}] };
    }
    return { name, build: (c) => [configured, ['-c', c], {}] };
  }
  const bash = findGitBash();
  if (bash) return { name: 'bash', build: (c) => [bash, ['-c', c], {}] };
  return { name: 'cmd', build: (c) => [c, [], { shell: true }] };
}

const shell = resolveShell();

// Runs a "!" command in the session's folder and streams its output to the channel.
export function runShell(channel, cwd, command) {
  const id = randomUUID();
  const [file, args, extra] = shell.build(command);
  channel.emit({ kind: 'shell_start', id, command, shell: shell.name });

  const child = spawn(file, args, { cwd, windowsHide: true, ...extra });
  child.stdout.on('data', (d) => channel.emit({ kind: 'shell_output', id, data: d.toString() }));
  child.stderr.on('data', (d) => channel.emit({ kind: 'shell_output', id, data: d.toString(), stderr: true }));
  child.on('error', (err) => channel.emit({ kind: 'shell_output', id, data: `${err.message}\n`, stderr: true }));
  child.on('close', (code) => {
    channel.emit({ kind: 'shell_exit', id, code });
    if (channel.shell === child) channel.shell = null;
  });
  channel.shell = child;
}

export function killShell(channel) {
  const child = channel.shell;
  if (!child || child.exitCode !== null) return false;
  // Kill the whole process tree; child.kill() leaves bash's children running on Windows.
  spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  return true;
}
