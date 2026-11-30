import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const AGY_BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');

const LABELS = { claude: 'Claude', gemini: 'Gemini' };
const LIMIT_RE = /hit your (?:session|usage) limit|rate limit|resets \d/i;
const CONTINUATION_RE = /^(continue|go on|keep going|proceed|yes|ok|okay|do it|carry on|resume)\.?$/i;

function clip(str, max) {
  const s = String(str || '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ---------- Source artifacts & memory discovery ----------

async function findClaudeSessionFile(sessionId) {
  const dirs = await readdir(CLAUDE_PROJECTS_DIR, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const candidate = path.join(CLAUDE_PROJECTS_DIR, d.name, `${sessionId}.jsonl`);
    if (existsSync(candidate)) {
      return { transcriptPath: candidate, memoryDir: path.join(CLAUDE_PROJECTS_DIR, d.name, 'memory') };
    }
  }
  return { transcriptPath: null, memoryDir: null };
}

async function readClaudeMemory(memoryDir, sessionId, touchedFiles) {
  if (!memoryDir || !existsSync(memoryDir)) return [];
  const files = (await readdir(memoryDir).catch(() => [])).filter((f) => f.endsWith('.md'));
  const touchedLower = new Set([...touchedFiles].map((p) => path.resolve(p).toLowerCase()));
  const notes = [];
  let budget = 2600;

  // Prefer memory notes touched in the active task slice first, then matching sessionId by recency.
  const entries = [];
  for (const f of files) {
    const full = path.join(memoryDir, f);
    const [text, st] = await Promise.all([readFile(full, 'utf8').catch(() => ''), stat(full).catch(() => null)]);
    if (!text.trim()) continue;
    const touched = f !== 'MEMORY.md' && touchedLower.has(path.resolve(full).toLowerCase());
    const matchesSession = text.includes(sessionId);
    const priority = touched ? 0 : matchesSession ? 1 : f === 'MEMORY.md' ? 2 : 3;
    entries.push({ file: f, full, text: text.trim(), priority, touched, mtime: st?.mtimeMs || 0 });
  }
  entries.sort((a, b) => a.priority - b.priority || b.mtime - a.mtime);

  const hasTouched = entries.some((x) => x.touched);
  const hasSession = entries.some((x) => x.priority <= 1);
  for (const e of entries) {
    if (hasTouched && !e.touched) continue; // active slice explicitly wrote/updated its own memory note
    if (!hasTouched && hasSession && e.priority > 1) continue;
    if (budget <= 0) break;
    const body = clip(e.text, Math.min(budget, 1800));
    budget -= body.length;
    notes.push({ path: e.full, content: body });
  }
  return notes;
}

async function findAgyArtifacts(sessionId) {
  const dir = path.join(AGY_BRAIN_DIR, sessionId);
  const transcriptPath = path.join(dir, '.system_generated', 'logs', 'transcript.jsonl');
  const notes = [];
  if (!existsSync(dir)) return { transcriptPath: null, notes };

  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  let budget = 2000;
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.md') || budget <= 0) continue;
    const full = path.join(dir, e.name);
    const text = (await readFile(full, 'utf8').catch(() => '')).trim();
    if (!text) continue;
    const body = clip(text, Math.min(budget, 1200));
    budget -= body.length;
    notes.push({ path: full, content: body });
  }
  return { transcriptPath: existsSync(transcriptPath) ? transcriptPath : null, notes };
}

async function getGitStatus(cwd) {
  if (!cwd) return '';
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'status', '--short'], {
      windowsHide: true,
      timeout: 2500,
    });
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
    if (!lines.length) return '';
    return lines.slice(0, 25).join('\n') + (lines.length > 25 ? `\n… (+${lines.length - 25} more)` : '');
  } catch {
    return '';
  }
}

// ---------- Active task slice extraction ----------

function humanUserText(m) {
  if (m.type !== 'user') return '';
  const c = m.message?.content;
  let text = '';
  if (typeof c === 'string') {
    text = c;
  } else if (Array.isArray(c)) {
    text = c
      .filter((b) => b?.type === 'text' && b.text)
      .map((b) => b.text)
      .join('\n');
  }
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('<') || trimmed.startsWith('[Request interrupted')) return '';
  return trimmed;
}

// Finds the start index of the current active task so old unrelated topics
// from multi-day conversations aren't dragged into the handoff brief.
function findActiveSliceStart(messages) {
  const humanIndices = [];
  for (let i = 0; i < messages.length; i++) {
    const txt = humanUserText(messages[i]);
    if (txt) humanIndices.push({ idx: i, txt });
  }
  if (!humanIndices.length) return 0;

  let substantiveCount = 0;
  let startIdx = humanIndices[humanIndices.length - 1].idx;
  for (let k = humanIndices.length - 1; k >= 0; k--) {
    const { idx, txt } = humanIndices[k];
    // Once we have a substantive request that already spans a deep work stretch,
    // stop walking back so unrelated earlier topics don't leak into the brief.
    if (substantiveCount >= 1 && messages.length - startIdx >= 40) break;
    startIdx = idx;
    if (!CONTINUATION_RE.test(txt) && txt.length >= 25) {
      substantiveCount++;
      if (substantiveCount >= 3) break;
    }
  }
  return startIdx;
}

function collectPathHints(input, files) {
  if (!input || typeof input !== 'object') return;
  for (const key of ['file_path', 'path', 'Path', 'TargetFile', 'DirectoryPath', 'SearchPath']) {
    if (typeof input[key] === 'string' && input[key].trim()) files.add(input[key].trim());
  }
}

function toolSummaryLine(name, input = {}) {
  const arg =
    input.command ??
    input.CommandLine ??
    input.file_path ??
    input.Path ??
    input.TargetFile ??
    input.pattern ??
    input.query ??
    input.Query ??
    input.toolSummary ??
    input.description ??
    '';
  const shortArg = clip(String(arg).replace(/\s+/g, ' '), 110);
  return shortArg ? `${name}: ${shortArg}` : name;
}

export async function buildHandoffBrief({ sessionId, sourceProfile, targetProfile, title, cwd, messages }) {
  const srcLabel = LABELS[sourceProfile] || sourceProfile;
  const dstLabel = LABELS[targetProfile] || targetProfile;

  const sliceStart = findActiveSliceStart(messages || []);
  const slice = (messages || []).slice(sliceStart);

  const userTurns = [];
  const assistantNotes = [];
  const recentTools = [];
  const files = new Set();
  const toolErrById = new Map();
  let hitLimit = false;

  for (const m of slice) {
    const uTxt = humanUserText(m);
    if (uTxt) {
      if (!CONTINUATION_RE.test(uTxt)) userTurns.push(clip(uTxt, 800));
      continue;
    }
    const content = m.message?.content;
    if (!Array.isArray(content)) continue;

    if (m.type === 'user') {
      for (const b of content) {
        if (b?.type === 'tool_result' && b.tool_use_id) toolErrById.set(b.tool_use_id, !!b.is_error);
      }
    } else if (m.type === 'assistant') {
      const texts = [];
      for (const b of content) {
        if (b?.type === 'text' && b.text?.trim()) {
          const t = b.text.trim();
          if (LIMIT_RE.test(t)) hitLimit = true;
          else texts.push(t);
        } else if (b?.type === 'tool_use') {
          collectPathHints(b.input, files);
          recentTools.push({ id: b.id, line: toolSummaryLine(b.name, b.input) });
        }
      }
      if (texts.length) assistantNotes.push(clip(texts.join('\n'), 700));
    }
  }

  const [{ transcriptPath, notes }, gitStatus] = await Promise.all([
    sourceProfile === 'claude'
      ? findClaudeSessionFile(sessionId).then(async ({ transcriptPath, memoryDir }) => ({
          transcriptPath,
          notes: await readClaudeMemory(memoryDir, sessionId, files),
        }))
      : findAgyArtifacts(sessionId),
    getGitStatus(cwd),
  ]);

  const isFork = sourceProfile === targetProfile;
  const sections = [];
  sections.push(
    isFork
      ? `Forked from ${srcLabel} conversation "${title || sessionId}" in \`${cwd || ''}\`.`
      : `Handoff from ${srcLabel} to ${dstLabel} — continuing "${title || sessionId}" in \`${cwd || ''}\`.`,
  );
  if (hitLimit) {
    sections.push(`Note: ${srcLabel} stopped mid-task due to a usage/rate limit.`);
  }

  if (userTurns.length) {
    sections.push(
      `## Active Request & Constraints\n` + userTurns.map((t, i) => `${i + 1}. ${t}`).join('\n'),
    );
  }

  if (notes.length) {
    sections.push(
      `## Saved Notes / Memory\n` +
        notes.map((n) => `### ${n.path}\n${n.content}`).join('\n\n'),
    );
  }

  const lastNotes = assistantNotes.slice(-5);
  if (lastNotes.length) {
    sections.push(
      `## Latest Progress from ${srcLabel}\n` + lastNotes.map((t) => `- ${t}`).join('\n'),
    );
  }

  const fileList = [...files].slice(-15);
  if (fileList.length) {
    sections.push(`## Recently Touched Files\n` + fileList.map((f) => `- ${f}`).join('\n'));
  }

  const lastTools = recentTools.slice(-6);
  if (lastTools.length) {
    sections.push(
      `## Last Tool Actions\n` +
        lastTools
          .map((t) => {
            const st = toolErrById.has(t.id) ? (toolErrById.get(t.id) ? ' [error]' : ' [ok]') : ' [pending/interrupted]';
            return `- ${t.line}${st}`;
          })
          .join('\n'),
    );
  }

  if (gitStatus) {
    sections.push(`## Current git status\n\`\`\`\n${gitStatus}\n\`\`\``);
  }

  if (transcriptPath) {
    sections.push(`Source transcript (if you need any earlier details): \`${transcriptPath}\``);
  }

  sections.push(
    isFork
      ? `## Instructions\nYou are continuing in a new branch forked from the conversation above. First verify the actual current state of the files on disk, respect every constraint above, and continue from here.`
      : `## Instructions\nFirst verify the actual current state of the files (and any in-flight work) on disk before making edits. Respect every constraint above and continue from where ${srcLabel} left off.`,
  );

  return sections.join('\n\n');
}
