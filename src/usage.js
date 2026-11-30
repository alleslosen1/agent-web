import { query } from '@anthropic-ai/claude-agent-sdk';
import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MS = 2 * 60 * 1000;
const PROBE_TIMEOUT_MS = 20 * 1000;

const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const AGY_BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
const AGY_BIN = process.env.AGENT_WEB_AGY || process.env.CLAUDE_WEB_AGY || 'agy';

const cache = new Map(); // profile -> { at, data }
const inflight = new Map(); // profile -> Promise

function emptyBucket() {
  return { tokens: 0, input: 0, output: 0, cached: 0, calls: 0 };
}

function addToBucket(bucket, input, output, cached) {
  bucket.input += input;
  bucket.output += output;
  bucket.cached += cached;
  bucket.tokens += input + output;
  bucket.calls += 1;
}

// ---------- Claude usage (SDK /usage rate limits, with local fallback) ----------

function parseWindow(win) {
  if (!win || win.utilization == null) return null;
  return {
    percent: Math.max(0, Math.min(100, Math.round(win.utilization))),
    resetsAt: win.resets_at || null,
  };
}

function formatClaudeSdkUsage(res) {
  if (!res?.rate_limits_available || !res.rate_limits) return null;
  const rl = res.rate_limits;
  const fiveHour = parseWindow(rl.five_hour);
  const weekly = parseWindow(rl.seven_day);
  if (!fiveHour && !weekly) return null;
  const sub = res.subscription_type
    ? res.subscription_type.charAt(0).toUpperCase() + res.subscription_type.slice(1)
    : 'Plan';
  return {
    profile: 'claude',
    kind: 'quota',
    label: `Claude ${sub}`,
    fiveHour,
    weekly,
    updatedAt: Date.now(),
  };
}

async function fetchClaudeSdkUsage(activeRunner) {
  const callUsage = (q) => {
    const fn = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET || q.usage;
    if (typeof fn !== 'function') return Promise.resolve(null);
    return fn.call(q, { skipBehaviors: true });
  };

  if (activeRunner && !activeRunner.closed && activeRunner.query) {
    try {
      const res = await callUsage(activeRunner.query);
      const parsed = formatClaudeSdkUsage(res);
      if (parsed) return parsed;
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
      timer = setTimeout(() => reject(new Error('Timed out reading Claude usage')), PROBE_TIMEOUT_MS);
    });
    const res = await Promise.race([callUsage(q), timeout]);
    return formatClaudeSdkUsage(res);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    q.close();
  }
}

async function scanClaudeLocalUsage() {
  const now = Date.now();
  const cutoff5h = now - FIVE_HOURS_MS;
  const cutoff7d = now - SEVEN_DAYS_MS;
  const fiveHour = emptyBucket();
  const weekly = emptyBucket();
  const seenMsgIds = new Set();

  const projDirs = await readdir(CLAUDE_PROJECTS_DIR, { withFileTypes: true }).catch(() => []);
  for (const d of projDirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(CLAUDE_PROJECTS_DIR, d.name);
    const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const full = path.join(dir, f.name);
      const st = await stat(full).catch(() => null);
      if (!st || st.mtimeMs < cutoff7d) continue;
      const raw = await readFile(full, 'utf8').catch(() => '');
      for (const line of raw.split('\n')) {
        if (!line.includes('"usage"')) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const ts = obj.timestamp ? Date.parse(obj.timestamp) : 0;
        if (!ts || ts < cutoff7d) continue;
        const msg = obj.message;
        const u = msg?.usage;
        if (!u) continue;
        // Deduplicate streaming/repeated assistant entries sharing the same message id.
        const msgId = msg.id || obj.uuid;
        if (msgId && seenMsgIds.has(msgId)) continue;
        if (msgId) seenMsgIds.add(msgId);
        const inp = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        const out = u.output_tokens || 0;
        const cached = u.cache_read_input_tokens || 0;
        addToBucket(weekly, inp, out, cached);
        if (ts >= cutoff5h) addToBucket(fiveHour, inp, out, cached);
      }
    }
  }

  return {
    profile: 'claude',
    kind: 'tokens',
    label: 'Claude local',
    fiveHour,
    weekly,
    updatedAt: now,
  };
}

// Live update hook called by Runner when Claude Code emits rate_limit_event.
export function recordClaudeRateLimit(info) {
  if (!info || info.utilization == null) return;
  const prev = cache.get('claude')?.data;
  const pct = Math.max(0, Math.min(100, Math.round(info.utilization <= 1 ? info.utilization * 100 : info.utilization)));
  const resetsAt = info.resetsAt ? new Date(info.resetsAt * 1000).toISOString() : null;
  const base =
    prev?.kind === 'quota'
      ? { ...prev, updatedAt: Date.now() }
      : { profile: 'claude', kind: 'quota', label: 'Claude Plan', fiveHour: null, weekly: null, updatedAt: Date.now() };
  if (info.rateLimitType === 'five_hour') base.fiveHour = { percent: pct, resetsAt };
  else if (info.rateLimitType === 'seven_day') base.weekly = { percent: pct, resetsAt };
  else return;
  cache.set('claude', { at: Date.now(), data: base });
}

// ---------- Gemini (agy) quota via `agy -p "/usage"`, with local fallback ----------

function parseAgyBucket(bucket) {
  if (!bucket || typeof bucket.remaining_fraction !== 'number') return null;
  const used = Math.max(0, Math.min(100, Math.round((1 - bucket.remaining_fraction) * 100)));
  const reset = bucket.reset_time && !String(bucket.reset_time).startsWith('1970-') ? bucket.reset_time : null;
  return { percent: used, resetsAt: reset };
}

async function fetchAgyQuotaUsage() {
  try {
    const { stdout } = await execFileAsync(
      AGY_BIN,
      ['-p', '/usage', '--output-format', 'json', '--disable-slash-commands=false'],
      { windowsHide: true, timeout: PROBE_TIMEOUT_MS },
    );
    const jsonLine = stdout.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
    if (!jsonLine) return null;
    const parsed = JSON.parse(jsonLine);
    const groups = parsed?.command?.data?.groups;
    if (!Array.isArray(groups)) return null;
    const geminiGroup = groups.find((g) => /gemini/i.test(g.name || '')) || groups[0];
    const buckets = geminiGroup?.buckets || [];
    const fiveHour = parseAgyBucket(buckets.find((b) => b.window === '5h' || /5h|five/i.test(b.id || b.name || '')));
    const weekly = parseAgyBucket(buckets.find((b) => b.window === 'weekly' || /week/i.test(b.id || b.name || '')));
    if (!fiveHour && !weekly) return null;
    return {
      profile: 'gemini',
      kind: 'quota',
      label: geminiGroup?.name || 'Gemini Models',
      fiveHour,
      weekly,
      updatedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

async function scanAgyLocalUsage() {
  const now = Date.now();
  const cutoff5h = now - FIVE_HOURS_MS;
  const cutoff7d = now - SEVEN_DAYS_MS;
  const fiveHour = emptyBucket();
  const weekly = emptyBucket();

  const dirs = await readdir(AGY_BRAIN_DIR, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const file = path.join(AGY_BRAIN_DIR, d.name, '.system_generated', 'logs', 'transcript.jsonl');
    const st = await stat(file).catch(() => null);
    if (!st || st.mtimeMs < cutoff7d) continue;
    const raw = await readFile(file, 'utf8').catch(() => '');
    for (const line of raw.split('\n')) {
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      let step;
      try {
        step = JSON.parse(line);
      } catch {
        continue;
      }
      if (step.type !== 'PLANNER_RESPONSE') continue;
      const ts = step.created_at ? Date.parse(step.created_at) : 0;
      if (!ts || ts < cutoff7d) continue;
      const inp = step.input_tokens || 0;
      const out = step.output_tokens || 0;
      const cached = step.cache_read_tokens || 0;
      addToBucket(weekly, inp, out, cached);
      if (ts >= cutoff5h) addToBucket(fiveHour, inp, out, cached);
    }
  }

  return {
    profile: 'gemini',
    kind: 'tokens',
    label: 'Gemini (agy) local',
    fiveHour,
    weekly,
    updatedAt: now,
  };
}

// ---------- Public entry point ----------

export async function getUsage(profile, { refresh = false, runners } = {}) {
  const key = profile === 'gemini' ? 'gemini' : 'claude';
  const hit = cache.get(key);
  if (!refresh && hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  if (!inflight.has(key)) {
    const task = (async () => {
      let data;
      if (key === 'gemini') {
        data = (await fetchAgyQuotaUsage()) || (await scanAgyLocalUsage());
      } else {
        const activeClaude = runners ? [...runners.values()].find((r) => r.profile === 'claude' && !r.closed) : null;
        data = (await fetchClaudeSdkUsage(activeClaude)) || (await scanClaudeLocalUsage());
      }
      cache.set(key, { at: Date.now(), data });
      return data;
    })().finally(() => inflight.delete(key));
    inflight.set(key, task);
  }
  return inflight.get(key);
}
