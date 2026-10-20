const $ = (id) => document.getElementById(id);
const log = $('log');
const input = $('input');

const hash = new URLSearchParams(location.hash.slice(1));
const token = hash.get('t') || readStored('claude-web-token');
if (token) writeStored('claude-web-token', token);

const state = {
  sessions: [],
  current: null, // { id, title, cwd }
  events: null,
  rendered: new Set(), // message uuids already on screen (history and live can overlap)
  tools: new Map(), // tool_use_id -> card element
  live: new Map(), // streaming content block index -> { el, text, type }
  shells: new Map(),
  busy: false,
};

// ---------- API ----------

async function api(path, body) {
  const res = await fetch(`/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-token': token || '', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---------- Sessions sidebar ----------

async function loadSessions() {
  try {
    const { sessions } = await api('/sessions');
    state.sessions = sessions;
    renderSessions();
  } catch (err) {
    $('session-list').innerHTML = `<p class="pad" style="color:var(--danger)">${esc(err.message)}</p>`;
  }
}

function renderSessions() {
  const groups = new Map();
  for (const s of state.sessions) {
    const key = s.cwd || '(unknown folder)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const list = $('session-list');
  list.innerHTML = '';
  if (!state.sessions.length) list.innerHTML = '<p class="muted pad">No sessions found.</p>';
  for (const [cwd, sessions] of groups) {
    list.append(el('div', { class: 'group-label', title: cwd }, cwd));
    for (const s of sessions) {
      const btn = el('button', { class: 'session' + (s.id === state.current?.id ? ' active' : ''), type: 'button' });
      btn.append(
        el('div', { class: 'session-title', title: s.title }, s.title || s.id),
        el('div', { class: 'session-meta' }, s.busy ? [el('span', { class: 'dot' }), 'working'] : timeAgo(s.lastModified)),
      );
      btn.onclick = () => openSession(s.id);
      btn.oncontextmenu = (e) => showSessionMenu(e, s);
      list.append(btn);
    }
  }
}

async function newSession() {
  const suggestion = state.current?.cwd || state.sessions[0]?.cwd || '';
  const cwd = prompt('Folder to start the new session in:', suggestion);
  if (!cwd) return;
  try {
    const { id, cwd: resolved } = await api('/sessions/new', { cwd });
    await openSession(id, { title: 'New session', cwd: resolved });
  } catch (err) {
    alert(err.message);
  }
}

// Right-click (or long-press on touch screens) on a session in the sidebar.
function showSessionMenu(e, session) {
  e.preventDefault();
  closeMenu();
  const menu = el('div', { class: 'menu', role: 'menu' });
  const del = el('button', { class: 'menu-item danger', type: 'button', role: 'menuitem' }, 'Delete conversation…');
  del.onclick = () => {
    closeMenu();
    deleteSessionUi(session);
  };
  menu.append(del);
  document.body.append(menu);
  // Keep the menu inside the window.
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(e.clientX, innerWidth - width - 8)}px`;
  menu.style.top = `${Math.min(e.clientY, innerHeight - height - 8)}px`;
  del.focus();
}

function closeMenu() {
  document.querySelector('.menu')?.remove();
}

async function deleteSessionUi(session) {
  const ok = confirm(
    `Delete "${session.title || session.id}"?\n\nThis permanently removes the conversation file from this computer. It can't be undone, and it will no longer appear in claude --resume.`,
  );
  if (!ok) return;
  try {
    await api(`/sessions/${session.id}/delete`, {});
  } catch (err) {
    alert(`Couldn't delete: ${err.message}`);
    return;
  }
  if (state.current?.id === session.id) {
    state.events?.close();
    state.current = null;
    setHash();
    setBusy(false);
    $('session-title').textContent = 'Pick a session';
    $('session-cwd').textContent = '';
    input.disabled = $('send').disabled = true;
    log.innerHTML = '<div class="empty">Conversation deleted.</div>';
  }
  await loadSessions();
}

// ---------- Opening a session ----------

async function openSession(id, preset) {
  state.events?.close();
  Object.assign(state, { rendered: new Set(), tools: new Map(), live: new Map(), shells: new Map() });
  const known = state.sessions.find((s) => s.id === id);
  state.current = { id, title: known?.title || preset?.title || id, cwd: known?.cwd || preset?.cwd || '' };
  setHash();
  document.body.classList.remove('nav-open');
  renderSessions();
  $('session-title').textContent = state.current.title;
  $('session-cwd').textContent = state.current.cwd;
  log.innerHTML = '<div class="msg note">Loading…</div>';

  let data;
  try {
    data = await api(`/sessions/${id}/messages`);
  } catch (err) {
    log.innerHTML = '';
    addNote(err.message, 'error');
    return;
  }
  if (state.current?.id !== id) return;
  log.innerHTML = '';
  if (data.cwd) $('session-cwd').textContent = state.current.cwd = data.cwd;
  for (const m of data.messages) renderMessage(m);
  if (!data.messages.length) addNote('No messages yet. Say something to start.');
  setBusy(data.busy);
  input.disabled = $('send').disabled = false;
  input.focus();
  scrollToBottom(true);

  const es = new EventSource(`/api/sessions/${id}/events?t=${encodeURIComponent(token)}`);
  es.onmessage = (e) => handleEvent(JSON.parse(e.data));
  state.events = es;
}

// ---------- Live events from the server ----------

function handleEvent(ev) {
  const stick = nearBottom();
  switch (ev.kind) {
    case 'sdk':
      handleSdk(ev.msg);
      break;
    case 'user':
      renderMessage({ type: 'user', uuid: ev.uuid, message: { role: 'user', content: ev.text } });
      break;
    case 'status':
      setBusy(ev.busy);
      if (!ev.busy) loadSessions();
      break;
    case 'permission':
      renderPermission(ev);
      break;
    case 'permission_done':
      finishPermission(ev.id);
      break;
    case 'shell_start':
      startShell(ev);
      break;
    case 'shell_output':
      shellOutput(ev);
      break;
    case 'shell_exit':
      shellExit(ev);
      break;
    case 'error':
      addNote(ev.message, 'error');
      break;
  }
  scrollToBottom(stick);
}

function handleSdk(msg) {
  if (msg.parent_tool_use_id) return; // subagent internals
  switch (msg.type) {
    case 'stream_event':
      handleStreamEvent(msg.event);
      break;
    case 'assistant':
      clearLive();
      renderMessage(msg);
      break;
    case 'user':
      renderMessage(msg);
      break;
    case 'result':
      clearLive();
      renderResult(msg);
      break;
    case 'system':
      if (msg.subtype === 'compact_boundary') addNote('Conversation compacted');
      if (msg.subtype === 'api_retry') addNote(`API error, retrying (attempt ${msg.attempt ?? ''})…`);
      break;
  }
}

// Streaming deltas are drawn into temporary "live" elements, then replaced by
// the finished block when the matching assistant message arrives.
function handleStreamEvent(event) {
  if (event.type === 'content_block_start') {
    const block = event.content_block;
    let item;
    if (block.type === 'text') {
      item = { type: 'text', text: '', el: el('div', { class: 'msg md' }) };
    } else if (block.type === 'thinking') {
      item = { type: 'thinking', text: '', el: el('div', { class: 'msg meta' }, 'Thinking…') };
    } else if (block.type === 'tool_use') {
      const card = toolCard(block.name, '', '');
      item = { type: 'tool', text: '', el: card, pre: card.querySelector('pre') };
      card.querySelector('.tool-state').textContent = 'preparing…';
    } else {
      return;
    }
    state.live.set(event.index, item);
    log.append(item.el);
  } else if (event.type === 'content_block_delta') {
    const item = state.live.get(event.index);
    const d = event.delta;
    if (!item) return;
    if (d.type === 'text_delta') {
      item.text += d.text;
      scheduleLiveRender(item);
    } else if (d.type === 'thinking_delta' && d.thinking) {
      item.text += d.thinking;
      item.el.textContent = item.text;
    } else if (d.type === 'input_json_delta') {
      item.text += d.partial_json;
      item.pre.textContent = item.text;
    }
  }
}

function scheduleLiveRender(item) {
  if (item.pending) return;
  item.pending = requestAnimationFrame(() => {
    item.pending = 0;
    const stick = nearBottom();
    item.el.innerHTML = md(item.text);
    scrollToBottom(stick);
  });
}

function clearLive() {
  for (const item of state.live.values()) {
    cancelAnimationFrame(item.pending);
    item.el.remove();
  }
  state.live.clear();
}

// ---------- Rendering messages (shared by history and live) ----------

function renderMessage(m) {
  if (m.parent_tool_use_id) return;
  if (m.uuid) {
    if (state.rendered.has(m.uuid)) return;
    state.rendered.add(m.uuid);
  }
  const content = m.message?.content;
  if (m.type === 'assistant') {
    for (const block of content || []) renderAssistantBlock(block);
  } else if (m.type === 'user') {
    if (typeof content === 'string') return renderUserText(content);
    for (const block of content || []) {
      if (block.type === 'text') renderUserText(block.text);
      else if (block.type === 'tool_result') renderToolResult(block);
      else if (block.type === 'image') log.append(el('div', { class: 'msg user' }, '[image]'));
    }
  }
}

function renderAssistantBlock(block) {
  if (block.type === 'text' && block.text.trim()) {
    log.append(el('div', { class: 'msg md', html: md(block.text) }));
  } else if (block.type === 'thinking' && block.thinking) {
    const d = el('details', { class: 'msg thinking' });
    d.append(el('summary', {}, 'Thinking'), el('div', {}, block.thinking));
    log.append(d);
  } else if (block.type === 'tool_use') {
    const card = toolCard(block.name, toolArg(block.name, block.input), toolInputText(block.name, block.input));
    state.tools.set(block.id, card);
    log.append(card);
  }
}

function renderUserText(text) {
  const trimmed = text.trim();
  if (!trimmed) return;
  // Claude Code stores slash commands, command output and reminders as tagged user text.
  if (trimmed.startsWith('<') || trimmed.startsWith('[Request interrupted')) {
    const plain = trimmed.replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').trim();
    if (plain) log.append(el('div', { class: 'msg meta' }, plain.length > 600 ? plain.slice(0, 600) + '…' : plain));
    return;
  }
  log.append(el('div', { class: 'msg user' }, text));
}

function renderToolResult(block) {
  const text = resultText(block.content);
  let card = state.tools.get(block.tool_use_id);
  if (!card) {
    card = toolCard('Result', '', '');
    log.append(card);
  }
  const stateEl = card.querySelector('.tool-state');
  stateEl.textContent = block.is_error ? 'error' : 'done';
  stateEl.classList.toggle('err', !!block.is_error);
  const pre = el('pre', { class: 'block' + (block.is_error ? ' err' : '') }, truncate(text, 30000));
  card.append(pre);
}

function renderResult(msg) {
  if (msg.subtype === 'success' && !msg.is_error) {
    const secs = (msg.duration_ms / 1000).toFixed(1);
    const cost = msg.total_cost_usd ? ` · $${msg.total_cost_usd.toFixed(3)}` : '';
    log.append(el('div', { class: 'msg result' }, `Done in ${secs}s${cost}`));
  } else {
    const detail = msg.errors?.join('\n') || msg.result || msg.subtype;
    addNote(`Stopped: ${detail}`, 'error');
  }
}

function toolCard(name, arg, body) {
  const d = el('details', { class: 'msg tool' });
  const summary = el('summary');
  summary.append(el('span', { class: 'tool-name' }, name), el('span', { class: 'tool-arg' }, arg), el('span', { class: 'tool-state' }, 'running…'));
  d.append(summary, el('pre', { class: 'block' }, body));
  return d;
}

function toolArg(name, input = {}) {
  const v = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt ?? input.skill ?? '';
  return String(v).split('\n')[0].slice(0, 200);
}

function toolInputText(name, input = {}) {
  if ((name === 'Bash' || name === 'PowerShell') && input.command) return input.command;
  return JSON.stringify(input, null, 2);
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
}

// ---------- Permission prompts ----------

function renderPermission(ev) {
  if (document.querySelector(`[data-permission="${ev.id}"]`)) return;
  const card = el('div', { class: 'msg permission', 'data-permission': ev.id });
  const isQuestion = ev.toolName === 'AskUserQuestion';
  card.append(el('div', { class: 'p-title' }, ev.title || (isQuestion ? 'Claude has a question' : `Claude wants to use ${ev.toolName}`)));
  if (ev.description) card.append(el('div', { class: 'p-desc' }, ev.description));

  const respond = async (decision, answers) => {
    card.querySelectorAll('button').forEach((b) => (b.disabled = true));
    card.dataset.choice = decision;
    try {
      await api(`/sessions/${state.current.id}/permission`, { id: ev.id, decision, answers });
    } catch (err) {
      addNote(err.message, 'error');
    }
  };
  const actions = el('div', { class: 'actions' });

  if (isQuestion) {
    const picks = (ev.input.questions || []).map((q) => renderQuestion(card, q));
    actions.append(
      button('Submit answers', 'primary', () => {
        const answers = {};
        for (const p of picks) {
          const value = p.value();
          if (value) answers[p.question] = value;
        }
        respond('allow', answers);
      }),
      button('Skip', '', () => respond('deny')),
    );
  } else {
    card.append(el('pre', { class: 'block' }, truncate(toolInputText(ev.toolName, ev.input), 4000)));
    actions.append(button('Allow', 'primary', () => respond('allow')));
    if (ev.canAlwaysAllow) actions.append(button('Always allow', '', () => respond('always')));
    actions.append(button('Deny', 'danger', () => respond('deny')));
  }
  card.append(actions);
  log.append(card);
}

function renderQuestion(card, q) {
  const wrap = el('div', { class: 'question' });
  const selected = new Set();
  const options = el('div', { class: 'options' });
  for (const opt of q.options || []) {
    const b = button(opt.label, '', () => {
      if (!q.multiSelect) {
        selected.clear();
        options.querySelectorAll('.btn').forEach((x) => x.classList.remove('selected'));
      }
      if (selected.has(opt.label)) selected.delete(opt.label);
      else selected.add(opt.label);
      b.classList.toggle('selected', selected.has(opt.label));
    });
    if (opt.description) b.title = opt.description;
    options.append(b);
  }
  const other = el('input', { type: 'text', placeholder: 'Or type your own answer' });
  wrap.append(el('div', { class: 'q' }, q.question), options, other);
  card.append(wrap);
  return {
    question: q.question,
    value: () => other.value.trim() || [...selected].join(', '),
  };
}

function finishPermission(id) {
  const card = document.querySelector(`[data-permission="${id}"]`);
  if (!card) return;
  const labels = { allow: 'Allowed', always: 'Always allowed', deny: 'Denied' };
  const title = card.querySelector('.p-title').textContent;
  card.replaceWith(el('div', { class: 'msg meta' }, `${labels[card.dataset.choice] || 'Answered'}: ${title}`));
}

// ---------- "!" shell commands ----------

function startShell(ev) {
  const card = el('div', { class: 'msg tool shell' });
  const head = el('div', { style: 'padding:6px 10px;display:flex;gap:8px' });
  const status = el('span', { class: 'tool-state' }, 'running…');
  head.append(el('span', { class: 'shell-cmd' }, `${ev.shell} $ ${ev.command}`), status);
  const pre = el('pre', { class: 'block' });
  card.append(head, pre);
  state.shells.set(ev.id, { card, pre, status });
  log.append(card);
}

function shellOutput(ev) {
  const s = state.shells.get(ev.id);
  if (!s) return;
  if (ev.stderr) s.pre.append(el('span', { style: 'color:var(--danger)' }, ev.data));
  else s.pre.append(ev.data);
}

function shellExit(ev) {
  const s = state.shells.get(ev.id);
  if (!s) return;
  s.status.textContent = ev.code === 0 ? 'exit 0' : `exit ${ev.code ?? 'killed'}`;
  s.status.classList.toggle('err', ev.code !== 0);
}

// ---------- Composer ----------

async function submit() {
  const text = input.value.trim();
  if (!text || !state.current) return;
  input.value = '';
  autosize();
  try {
    if (text.startsWith('!')) {
      await api(`/sessions/${state.current.id}/shell`, { command: text.slice(1).trim() });
    } else {
      await api(`/sessions/${state.current.id}/send`, { text });
    }
  } catch (err) {
    addNote(err.message, 'error');
    input.value = text;
  }
}

function autosize() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight + 2}px`;
}

function setBusy(busy) {
  state.busy = busy;
  $('status').hidden = !busy;
  $('stop').hidden = !busy;
}

// ---------- Helpers ----------

function addNote(text, cls = 'note') {
  log.append(el('div', { class: `msg ${cls}` }, text));
}

function el(tag, attrs = {}, children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'html') node.innerHTML = v;
    else node.setAttribute(k, v);
  }
  if (children != null) node.append(...[].concat(children));
  return node;
}

function button(label, cls, onclick) {
  const b = el('button', { class: `btn small ${cls}`, type: 'button' }, label);
  b.onclick = onclick;
  return b;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function truncate(s, n) {
  return s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s;
}

// A small Markdown renderer: code fences, inline code, bold, headings, links, tables.
function md(src) {
  return src
    .split(/^```/m)
    .map((part, i) => {
      if (i % 2) {
        const nl = part.indexOf('\n');
        const code = nl >= 0 ? part.slice(nl + 1) : part;
        return `<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`;
      }
      return mdBlocks(part);
    })
    .join('');
}

function mdBlocks(text) {
  const out = [];
  for (const para of text.split(/\n{2,}/)) {
    const lines = para.split('\n').filter((l) => l.trim() !== '' || para.trim() === '');
    if (!para.trim()) continue;
    if (lines.length >= 2 && lines.every((l) => l.trim().startsWith('|')) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[1])) {
      const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => mdInline(c.trim()));
      const head = cells(lines[0]).map((c) => `<th>${c}</th>`).join('');
      const body = lines.slice(2).map((l) => `<tr>${cells(l).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
      out.push(`<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`);
      continue;
    }
    out.push(`<p>${lines.map((l) => mdLine(l)).join('\n')}</p>`);
  }
  return out.join('');
}

function mdLine(line) {
  const h = line.match(/^(#{1,6})\s+(.*)$/);
  if (h) return `<strong class="h">${mdInline(h[2])}</strong>`;
  return mdInline(line.replace(/^(\s*)[-*]\s+/, '$1• '));
}

function mdInline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
}

function timeAgo(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

function nearBottom() {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 120;
}

function scrollToBottom(stick) {
  if (stick) log.scrollTop = log.scrollHeight;
}

function setHash() {
  const p = new URLSearchParams({ t: token || '' });
  if (state.current) p.set('s', state.current.id);
  history.replaceState(null, '', `#${p}`);
}

function readStored(key) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key, value) {
  try {
    sessionStorage.setItem(key, value);
  } catch {}
}

// ---------- Wiring ----------

$('composer').onsubmit = (e) => {
  e.preventDefault();
  submit();
};
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
});
input.addEventListener('input', autosize);
$('new-session').onclick = newSession;
$('stop').onclick = () => state.current && api(`/sessions/${state.current.id}/interrupt`, {}).catch((err) => addNote(err.message, 'error'));
$('menu').onclick = () => document.body.classList.toggle('nav-open');
$('scrim').onclick = () => document.body.classList.remove('nav-open');
document.addEventListener('click', (e) => !e.target.closest('.menu') && closeMenu());
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeMenu());
$('session-list').addEventListener('scroll', closeMenu);
addEventListener('blur', closeMenu);
$('auto-allow').onchange = async (e) => {
  try {
    await api('/settings', { autoAllow: e.target.checked });
  } catch (err) {
    e.target.checked = !e.target.checked;
    alert(err.message);
  }
};

if (!token) {
  log.innerHTML = '<div class="empty">Missing access token. Open the link that <code>claude-web</code> printed in the terminal.</div>';
} else {
  api('/settings').then((s) => ($('auto-allow').checked = s.autoAllow)).catch(() => {});
  await loadSessions();
  const wanted = hash.get('s');
  if (wanted) openSession(wanted);
}
