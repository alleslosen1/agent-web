const $ = (id) => document.getElementById(id);
const log = $('log');
const input = $('input');

const hash = new URLSearchParams(location.hash.slice(1));
const token = hash.get('t') || readStored('agent-web-token') || readStored('claude-web-token');
if (token) writeStored('agent-web-token', token);

const state = {
  sessions: [],
  current: null, // { id, title, cwd }
  events: null,
  rendered: new Set(), // message uuids already on screen (history and live can overlap)
  tools: new Map(), // tool_use_id -> card element
  live: new Map(), // streaming content block index -> { el, text, type }
  shells: new Map(),
  busy: false,
  commands: [], // slash commands available in the current session's folder
  profile: (readLocal('agent-web-profile') || readLocal('claude-web-profile')) === 'gemini' ? 'gemini' : 'claude',
  gemini: null, // { available, model, mode } from the server
  models: { claude: null, gemini: null }, // profile -> [{ value, resolvedModel, displayName, description }]
  modelsLoading: { claude: false, gemini: false },
  selectedModels: { claude: '', gemini: '' }, // profile default model from /api/settings
  usage: { claude: null, gemini: null },
};
document.body.dataset.profile = state.profile;
const PROFILE_LABELS = { claude: 'Claude', gemini: 'Gemini' };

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
  const visible = state.sessions.filter((s) => (s.profile || 'claude') === state.profile);
  const groups = new Map();
  for (const s of visible) {
    const key = s.cwd || '(unknown folder)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const list = $('session-list');
  list.innerHTML = '';
  if (state.profile === 'gemini' && state.gemini && !state.gemini.available) {
    list.append(
      el('p', { class: 'pad warn' }, [
        'Antigravity CLI (',
        el('code', {}, 'agy'),
        ') was not found in PATH. Install and sign in to ',
        el('code', {}, 'agy'),
        ', then restart agent-web.',
      ]),
    );
  }
  if (!visible.length) {
    list.append(el('p', { class: 'muted pad' }, `No ${PROFILE_LABELS[state.profile]} conversations yet. Use + New to start one.`));
  }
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
  const visible = state.sessions.filter((s) => (s.profile || 'claude') === state.profile);
  const suggestion = state.current?.cwd || visible[0]?.cwd || state.sessions[0]?.cwd || '';
  const cwd = prompt(`Folder to start the new ${PROFILE_LABELS[state.profile]} conversation in:`, suggestion);
  if (!cwd) return;
  try {
    const { id, cwd: resolved } = await api('/sessions/new', { cwd, profile: state.profile });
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
  const item = (label, cls, action) => {
    const b = el('button', { class: `menu-item ${cls}`, type: 'button', role: 'menuitem' }, label);
    b.onclick = () => {
      closeMenu();
      action(session);
    };
    return b;
  };
  const rename = item('Rename conversation…', '', renameSessionUi);
  const fork = item('Fork conversation', '', forkSessionUi);
  const target = (session.profile || 'claude') === 'claude' ? 'gemini' : 'claude';
  const relay = item(`Continue in ${PROFILE_LABELS[target]}`, '', handoffSession);
  menu.append(fork, relay, rename, item('Delete conversation…', 'danger', deleteSessionUi));
  document.body.append(menu);
  // Keep the menu inside the window.
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(e.clientX, innerWidth - width - 8)}px`;
  menu.style.top = `${Math.min(e.clientY, innerHeight - height - 8)}px`;
  rename.focus();
}

async function renameSessionUi(session) {
  const title = prompt('New name for this conversation:', session.title || '')?.trim();
  if (!title || title === session.title) return;
  try {
    const result = await api(`/sessions/${session.id}/rename`, { title });
    session.title = result.title;
  } catch (err) {
    alert(`Couldn't rename: ${err.message}`);
    return;
  }
  if (state.current?.id === session.id) $('session-title').textContent = state.current.title = session.title;
  await loadSessions();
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
  if (state.current?.id === session.id) closeCurrent('Conversation deleted.');
  await loadSessions();
}

// Clears the main panel. A reply still running keeps going on the server.
function closeCurrent(message) {
  state.events?.close();
  state.current = null;
  closeCommandMenu();
  setHash();
  setBusy(false);
  $('session-title').textContent = 'Pick a session';
  $('session-cwd').textContent = '';
  $('fork').hidden = true;
  $('handoff').hidden = true;
  renderModelSelect();
  input.disabled = $('send').disabled = true;
  log.innerHTML = `<div class="empty">${esc(message)}</div>`;
}

// ---------- Profiles (Claude / Gemini) ----------

function setProfile(profile, { keepCurrent = false } = {}) {
  state.profile = profile;
  document.body.dataset.profile = profile;
  writeLocal('agent-web-profile', profile);
  input.placeholder = `Message ${PROFILE_LABELS[profile]}, or ! for a shell command`;
  for (const b of document.querySelectorAll('#profile-switch button')) {
    b.setAttribute('aria-checked', String(b.dataset.profile === profile));
  }
  if (!keepCurrent && state.current && state.current.profile !== profile) {
    closeCurrent('Choose a conversation on the left, or start a new one.');
  }
  renderSessions();
  renderModelSelect();
  loadModels(profile);
  renderUsage();
  loadUsage();
}

function resolveModelOption(models, rawModel, preferredValue = null) {
  if (!models?.length) return rawModel || '';
  if (!rawModel || rawModel === 'default') return models[0].value;
  const exact = models.find((m) => m.value === rawModel);
  if (exact) return exact.value;
  if (preferredValue !== null) {
    const pref = models.find((m) => m.value === preferredValue);
    if (pref && pref.resolvedModel === rawModel) return pref.value;
  }
  const byResolved = models.find((m) => m.resolvedModel === rawModel);
  if (byResolved) return byResolved.value;
  const lower = String(rawModel).toLowerCase();
  const byName = models.find((m) => m.displayName.toLowerCase() === lower);
  if (byName) return byName.value;
  return null;
}

function renderModelSelect() {
  const sel = $('model-select');
  const profile = state.current?.profile || state.profile;
  const models = state.models[profile];
  const rawModel = state.current
    ? (state.current.model ?? state.selectedModels[profile] ?? '')
    : (state.selectedModels[profile] ?? '');
  const prevValue = sel.dataset.profile === profile ? sel.value : null;

  sel.dataset.profile = profile;
  sel.innerHTML = '';

  if (!models) {
    const label = rawModel || (state.modelsLoading[profile] ? 'Loading models…' : 'Default');
    sel.append(el('option', { value: rawModel || '' }, label));
    sel.disabled = true;
    sel.title = 'Loading available models…';
    return;
  }

  for (const m of models) {
    const opt = el('option', { value: m.value }, m.displayName);
    if (m.description) opt.title = m.description;
    sel.append(opt);
  }

  const resolved =
    resolveModelOption(models, rawModel, prevValue) ??
    resolveModelOption(models, state.selectedModels[profile]) ??
    models[0]?.value ??
    '';
  sel.value = resolved;
  sel.disabled = models.length <= 1;
  const chosen = models.find((m) => m.value === resolved);
  sel.title = chosen?.description ? `${chosen.displayName} — ${chosen.description}` : chosen?.displayName || 'Select model';
}

async function loadModels(profile, refresh = false) {
  if (!token) return;
  if (!refresh && (state.models[profile] || state.modelsLoading[profile])) return;
  state.modelsLoading[profile] = true;
  if ((state.current?.profile || state.profile) === profile) renderModelSelect();
  try {
    const data = await api(`/models?profile=${profile}${refresh ? '&refresh=1' : ''}`);
    state.models[profile] = Array.isArray(data.models) ? data.models : [];
    if (typeof data.selected === 'string' && !state.selectedModels[profile]) {
      state.selectedModels[profile] = data.selected;
    }
  } catch {
    state.models[profile] = [{ value: '', resolvedModel: '', displayName: 'Default', description: '' }];
  } finally {
    state.modelsLoading[profile] = false;
    if ((state.current?.profile || state.profile) === profile) renderModelSelect();
  }
}

function updateHandoffButton() {
  const btn = $('handoff');
  const forkBtn = $('fork');
  if (!state.current || !state.current.hasMessages) {
    btn.hidden = true;
    forkBtn.hidden = true;
    return;
  }
  forkBtn.hidden = false;
  forkBtn.disabled = false;
  forkBtn.title =
    state.current.profile === 'gemini'
      ? 'Fork this conversation into a new Gemini branch (via context brief)'
      : 'Fork this conversation into a new Claude branch';
  const target = state.current.profile === 'gemini' ? 'claude' : 'gemini';
  btn.hidden = false;
  btn.disabled = false;
  btn.dataset.target = target;
  btn.textContent = `→ ${PROFILE_LABELS[target]}`;
  btn.title = `Continue this conversation in a new ${PROFILE_LABELS[target]} session`;
}

async function forkSessionUi(session) {
  const forkBtn = $('fork');
  if (!forkBtn.hidden) forkBtn.disabled = true;
  try {
    const res = await api(`/sessions/${session.id}/fork`, { title: session.title || '' });
    if (res.mode === 'native') {
      await loadSessions();
      await openSession(res.id, { title: res.title || `${session.title || session.id} (fork)`, cwd: res.cwd });
      addNote(`Forked from "${session.title || session.id}".`);
    } else {
      setProfile(res.profile, { keepCurrent: true });
      await openSession(res.id, { title: res.title || 'Forked session', cwd: res.cwd });
      log.querySelector('.start-hint')?.remove();
      addNote(`Fork brief prepared from "${session.title || session.id}" — review below or press Enter to start the branch.`);
      input.value = res.prompt;
      autosize();
      input.scrollTop = 0;
      input.focus();
    }
  } catch (err) {
    alert(`Couldn't fork: ${err.message}`);
  } finally {
    updateHandoffButton();
  }
}

async function handoffSession(session) {
  const source = session.profile || 'claude';
  const target = source === 'claude' ? 'gemini' : 'claude';
  const btn = $('handoff');
  if (!btn.hidden) btn.disabled = true;
  try {
    const res = await api(`/sessions/${session.id}/handoff`, { target, title: session.title || '' });
    setProfile(target, { keepCurrent: true });
    await openSession(res.id, { title: `Relay from ${PROFILE_LABELS[source]}`, cwd: res.cwd });
    log.querySelector('.start-hint')?.remove();
    addNote(
      `Handoff brief prepared from ${PROFILE_LABELS[source]} ("${session.title || session.id}") — review below or press Enter to send.`,
    );
    input.value = res.prompt;
    autosize();
    input.scrollTop = 0;
    input.focus();
  } catch (err) {
    alert(`Couldn't hand off: ${err.message}`);
  } finally {
    updateHandoffButton();
  }
}

// ---------- Opening a session ----------

let openCount = 0;

async function openSession(id, preset) {
  // A newer open (e.g. a double-click) supersedes this one once it finishes loading.
  const openId = ++openCount;
  state.events?.close();
  Object.assign(state, { rendered: new Set(), tools: new Map(), live: new Map(), shells: new Map(), commands: [] });
  closeCommandMenu();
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
    if (openId !== openCount) return;
    log.innerHTML = '';
    addNote(err.message, 'error');
    return;
  }
  if (openId !== openCount) return;
  log.innerHTML = '';
  if (data.cwd) $('session-cwd').textContent = state.current.cwd = data.cwd;
  state.current.profile = data.profile || 'claude';
  state.current.model = data.model ?? '';
  state.current.hasMessages = data.messages.length > 0;
  if (state.current.profile !== state.profile) setProfile(state.current.profile, { keepCurrent: true });
  renderModelSelect();
  loadModels(state.current.profile);
  updateHandoffButton();
  for (const m of data.messages) renderMessage(m);
  if (!data.messages.length) log.append(el('div', { class: 'msg note start-hint' }, 'No messages yet. Say something to start.'));
  setBusy(data.busy);
  input.disabled = $('send').disabled = false;
  input.focus();
  scrollToBottom(true);

  const es = new EventSource(`/api/sessions/${id}/events?t=${encodeURIComponent(token)}`);
  es.onmessage = (e) => handleEvent(JSON.parse(e.data));
  state.events = es;
  loadCommands(id);
}

// ---------- Live events from the server ----------

function handleEvent(ev) {
  const stick = nearBottom();
  switch (ev.kind) {
    case 'sdk':
      handleSdk(ev.msg);
      break;
    case 'user':
      renderMessage({ type: 'user', uuid: ev.uuid, message: { role: 'user', content: ev.content ?? ev.text } });
      break;
    case 'status':
      setBusy(ev.busy);
      if (!ev.busy) {
        loadSessions();
        loadUsage(true);
      }
      break;
    case 'session_id':
      if (state.current && ev.id) {
        state.current.id = ev.id;
        setHash();
      }
      if (state.current && ev.model !== undefined && ev.model !== null) {
        state.current.model = ev.model;
        renderModelSelect();
      }
      loadSessions();
      break;
    case 'model':
      if (state.current && ev.model !== undefined && ev.model !== null) {
        state.current.model = ev.model;
        renderModelSelect();
      }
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
      if (msg.subtype === 'commands_changed') loadCommands(state.current.id);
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
  log.querySelector('.start-hint')?.remove();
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
      else if (block.type === 'image') renderUserImage(block);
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

const USER_FOLD_LINES = 15;
const USER_PREVIEW_LINES = 6;

function renderUserText(text) {
  const trimmed = text.trim();
  if (!trimmed) return;
  // Claude Code stores slash commands, command output and reminders as tagged user text.
  if (trimmed.startsWith('<') || trimmed.startsWith('[Request interrupted')) {
    const plain = trimmed.replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').trim();
    if (plain) log.append(el('div', { class: 'msg meta' }, plain.length > 600 ? plain.slice(0, 600) + '…' : plain));
    return;
  }
  const lines = text.split('\n');
  if (lines.length <= USER_FOLD_LINES) {
    log.append(el('div', { class: 'msg user' }, text));
    return;
  }
  // Long messages (usually pastes) show their first lines until expanded.
  const preview = `${lines.slice(0, USER_PREVIEW_LINES).join('\n')}\n…`;
  const body = el('span', {}, preview);
  const toggle = button(`Show all ${lines.length} lines`, 'link', () => {
    const open = body.textContent === preview;
    body.textContent = open ? text : preview;
    toggle.textContent = open ? 'Show less' : `Show all ${lines.length} lines`;
  });
  log.append(el('div', { class: 'msg user' }, [body, el('br'), toggle]));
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
  const v =
    input.command ??
    input.CommandLine ??
    input.file_path ??
    input.Path ??
    input.TargetFile ??
    input.DirectoryPath ??
    input.pattern ??
    input.url ??
    input.Url ??
    input.query ??
    input.Query ??
    input.toolSummary ??
    input.description ??
    input.prompt ??
    input.skill ??
    '';
  return String(v).split('\n')[0].slice(0, 200);
}

function toolInputText(name, input = {}) {
  if ((name === 'Bash' || name === 'PowerShell' || name === 'run_command') && (input.command || input.CommandLine)) {
    return input.command || input.CommandLine;
  }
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
  const model = PROFILE_LABELS[state.current?.profile || state.profile];
  card.append(el('div', { class: 'p-title' }, ev.title || (isQuestion ? `${model} has a question` : `${model} wants to use ${ev.toolName}`)));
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

function renderUserImage(block) {
  const s = block.source || {};
  const src = s.type === 'base64' ? `data:${s.media_type};base64,${s.data}` : s.type === 'url' ? s.url : null;
  if (!src) return log.append(el('div', { class: 'msg user' }, '[image]'));
  const img = el('img', { class: 'msg-image', src, alt: 'Pasted image', title: 'Click to enlarge' });
  img.onclick = () => img.classList.toggle('large');
  log.append(el('div', { class: 'msg user image' }, img));
}

// ---------- Composer ----------

// Pasted images are shown as "[Image #1]" in the box and as thumbnails above
// it, and sent along with the message. They're scaled to the size Claude uses.
const IMAGE_MAX_EDGE = 1568;
const IMAGE_MAX_BYTES = 3.5 * 1024 * 1024;
const images = { items: [], count: 0 }; // { label, mediaType, data }

async function encodeImage(blob) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const supported = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(blob.type);
  let out = blob;
  if (scale < 1 || !supported || blob.size > IMAGE_MAX_BYTES) {
    const canvas = Object.assign(document.createElement('canvas'), {
      width: Math.round(bitmap.width * scale),
      height: Math.round(bitmap.height * scale),
    });
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const toBlob = (type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));
    // PNG keeps screenshot text sharp; fall back to JPEG for large photos.
    out = await toBlob('image/png');
    if (out.size > IMAGE_MAX_BYTES) out = await toBlob('image/jpeg', 0.9);
  }
  bitmap.close();
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(out);
  });
  return { mediaType: out.type, data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
}

async function pasteImages(files) {
  for (const file of files) {
    const label = `[Image #${++images.count}]`;
    insertAtCursor(label);
    try {
      images.items.push({ label, ...(await encodeImage(file)) });
    } catch (err) {
      input.value = input.value.replace(`${label} `, '').replace(label, '');
      addNote(`Couldn't read the pasted image: ${err.message}`, 'error');
    }
    renderAttachments();
  }
}

// Drops images whose placeholder was deleted from the message box.
function pruneImages() {
  const before = images.items.length;
  images.items = images.items.filter((img) => input.value.includes(img.label));
  if (images.items.length !== before) renderAttachments();
}

function removeImage(label) {
  input.value = input.value.replace(`${label} `, '').replace(label, '');
  autosize();
  pruneImages();
  input.focus();
}

function renderAttachments() {
  const strip = $('attachments');
  strip.innerHTML = '';
  strip.hidden = !images.items.length;
  for (const img of images.items) {
    const remove = el('button', { class: 'chip-remove', type: 'button', title: 'Remove image', 'aria-label': `Remove ${img.label}` }, '×');
    remove.onclick = () => removeImage(img.label);
    strip.append(
      el('div', { class: 'chip' }, [el('img', { src: `data:${img.mediaType};base64,${img.data}`, alt: img.label }), el('span', {}, img.label.slice(1, -1)), remove]),
    );
  }
}

function clearImages() {
  images.items = [];
  images.count = 0;
  renderAttachments();
}

// Long pastes are shown as "[Pasted text #1 +42 lines]" in the box, like the
// terminal, and swapped back for the full text when the message is sent.
const PASTE_MAX_LINES = 10;
const PASTE_MAX_CHARS = 1000;
const pastes = { items: new Map(), count: 0 };

function onPaste(e) {
  const text = e.clipboardData?.getData('text/plain');
  if (!text) {
    // No text on the clipboard: paste any images instead. (When both are there,
    // as when copying Excel cells, the text is what's wanted.)
    const files = [...(e.clipboardData?.items || [])]
      .filter((i) => i.kind === 'file' && i.type.startsWith('image/'))
      .map((i) => i.getAsFile())
      .filter(Boolean);
    if (files.length) {
      e.preventDefault();
      pasteImages(files);
    }
    return;
  }
  const lines = text.split(/\r\n|\r|\n/).length;
  if (lines <= PASTE_MAX_LINES && text.length <= PASTE_MAX_CHARS) return;
  e.preventDefault();
  const n = ++pastes.count;
  const label = lines > 1 ? `[Pasted text #${n} +${lines} lines]` : `[Pasted text #${n} ${text.length} chars]`;
  pastes.items.set(label, text.replace(/\r\n?/g, '\n'));
  input.setRangeText(label, input.selectionStart, input.selectionEnd, 'end');
  autosize();
}

// Backspace right after a placeholder removes the whole placeholder.
function deletePastePlaceholder(e) {
  if (e.key !== 'Backspace' || input.selectionStart !== input.selectionEnd) return;
  const before = input.value.slice(0, input.selectionStart);
  for (const label of [...pastes.items.keys(), ...images.items.map((img) => img.label)]) {
    if (!before.endsWith(label)) continue;
    e.preventDefault();
    input.setRangeText('', input.selectionStart - label.length, input.selectionStart, 'end');
    autosize();
    pruneImages();
    return;
  }
}

function expandPastes(text) {
  for (const [label, full] of pastes.items) text = text.split(label).join(full);
  return text;
}

async function submit() {
  const raw = input.value.trim();
  if (!raw || !state.current) return;
  const text = expandPastes(raw);
  const attached = images.items.filter((img) => raw.includes(img.label));
  if (text.startsWith('!') && attached.length) {
    addNote("Images can't be sent with ! shell commands. Remove them or drop the !.", 'error');
    return;
  }
  input.value = '';
  autosize();
  try {
    if (text.startsWith('!')) {
      await api(`/sessions/${state.current.id}/shell`, { command: text.slice(1).trim() });
    } else {
      const payload = attached.map(({ mediaType, data }) => ({ mediaType, data }));
      await api(`/sessions/${state.current.id}/send`, { text, ...(payload.length ? { images: payload } : {}) });
      if (!state.current.hasMessages) {
        state.current.hasMessages = true;
        updateHandoffButton();
      }
    }
    pastes.items.clear();
    pastes.count = 0;
    clearImages();
  } catch (err) {
    addNote(err.message, 'error');
    input.value = raw;
    autosize();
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

// ---------- Slash command menu ----------

const cmdMenu = { el: null, items: [], index: 0 };

async function loadCommands(id) {
  try {
    const { commands } = await api(`/sessions/${id}/commands`);
    if (state.current?.id !== id) return;
    state.commands = commands;
    updateCommandMenu();
  } catch {
    // The menu is a convenience; typing a command by hand still works.
  }
}

// The text after "/" while the cursor is still inside the command word, else null.
function slashQuery() {
  const m = input.value.match(/^\/(\S*)/);
  if (!m || input.selectionStart !== input.selectionEnd || input.selectionStart > m[0].length) return null;
  return m[1].toLowerCase();
}

function matchCommands(q) {
  const scored = [];
  for (const c of state.commands) {
    const names = [c.name, ...c.aliases].map((n) => n.toLowerCase());
    let score = -1;
    if (!q || names.some((n) => n.startsWith(q))) score = names.includes(q) ? 0 : 1;
    else if (names.some((n) => n.split(/[:\-_]/).some((part) => part.startsWith(q)))) score = 2;
    else if (names.some((n) => n.includes(q)) || c.description.toLowerCase().includes(q)) score = 3;
    if (score >= 0) scored.push({ c, score });
  }
  return scored.sort((a, b) => a.score - b.score || a.c.name.localeCompare(b.c.name)).map((s) => s.c);
}

function updateCommandMenu() {
  const q = slashQuery();
  const items = q === null ? [] : matchCommands(q).slice(0, 200);
  if (!items.length) return closeCommandMenu();
  cmdMenu.items = items;
  cmdMenu.index = 0;
  if (!cmdMenu.el) {
    cmdMenu.el = el('div', { class: 'cmd-menu', role: 'listbox' });
    $('composer').append(cmdMenu.el);
  }
  cmdMenu.el.innerHTML = '';
  items.forEach((c, i) => {
    const row = el('div', { class: `cmd${i === 0 ? ' active' : ''}`, role: 'option' });
    row.append(el('span', { class: 'cmd-name' }, `/${c.name}`), el('span', { class: 'cmd-hint' }, c.argumentHint), el('span', { class: 'cmd-desc' }, c.description));
    // mousedown, not click, so the message box keeps focus.
    row.onmousedown = (e) => {
      e.preventDefault();
      chooseCommand(i);
    };
    cmdMenu.el.append(row);
  });
  cmdMenu.el.scrollTop = 0;
}

function moveCommand(delta) {
  const rows = cmdMenu.el.children;
  rows[cmdMenu.index]?.classList.remove('active');
  cmdMenu.index = (cmdMenu.index + delta + rows.length) % rows.length;
  rows[cmdMenu.index].classList.add('active');
  rows[cmdMenu.index].scrollIntoView({ block: 'nearest' });
}

function chooseCommand(i, sendNow = false) {
  const c = cmdMenu.items[i];
  if (!c) return;
  const rest = input.value.replace(/^\/\S*\s*/, '');
  input.value = `/${c.name} ${rest}`;
  input.setSelectionRange(c.name.length + 2, c.name.length + 2);
  closeCommandMenu();
  autosize();
  input.focus();
  if (sendNow) submit();
}

function closeCommandMenu() {
  cmdMenu.el?.remove();
  Object.assign(cmdMenu, { el: null, items: [], index: 0 });
}

// Returns true when the key was used by the menu.
function handleCommandKeys(e) {
  if (!cmdMenu.el || e.isComposing) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    moveCommand(e.key === 'ArrowDown' ? 1 : -1);
    return true;
  }
  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
    e.preventDefault();
    // Enter runs a command right away when it takes no arguments and none were typed.
    const c = cmdMenu.items[cmdMenu.index];
    const nothingTyped = !input.value.replace(/^\/\S*/, '').trim();
    chooseCommand(cmdMenu.index, e.key === 'Enter' && !c.argumentHint && nothingTyped);
    return true;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    closeCommandMenu();
    return true;
  }
  return false;
}

// ---------- Dropping files from File Explorer ----------

const main = document.querySelector('main');
let dragDepth = 0;

function hasFiles(e) {
  return [...(e.dataTransfer?.types || [])].includes('Files');
}

function endDrag() {
  dragDepth = 0;
  main.classList.remove('dropping');
}

async function onDrop(e) {
  if (!hasFiles(e)) return;
  e.preventDefault();
  endDrag();
  if (!state.current) return;
  // Read everything now: the browser empties dataTransfer once this handler awaits.
  const items = [...e.dataTransfer.items]
    .filter((i) => i.kind === 'file')
    .map((i) => {
      const file = i.getAsFile();
      const entry = i.webkitGetAsEntry?.();
      return { name: file?.name || entry?.name, size: file?.size ?? 0, lastModified: file?.lastModified ?? 0, dir: !!entry?.isDirectory };
    })
    .filter((item) => item.name);
  if (!items.length) return;

  let paths;
  try {
    ({ paths } = await api('/resolve-paths', { items }));
  } catch (err) {
    addNote(err.message, 'error');
    return;
  }
  const found = paths.filter((p) => p.path).map((p) => (/\s/.test(p.path) ? `"${p.path}"` : p.path));
  const missing = paths.filter((p) => !p.path).map((p) => p.name);
  if (found.length) insertAtCursor(found.join(' '));
  if (missing.length) {
    addNote(
      `Couldn't find where ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} on disk. Drag from a File Explorer window, or select the file and press Ctrl+Shift+C ("Copy as path"), then paste.`,
      'error',
    );
    scrollToBottom(true);
  }
}

function insertAtCursor(text) {
  if (document.activeElement !== input) input.setSelectionRange(input.value.length, input.value.length);
  const start = input.selectionStart;
  const before = input.value.slice(0, start);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  input.setRangeText(`${lead}${text} `, start, input.selectionEnd, 'end');
  input.focus();
  autosize();
}

// ---------- Usage tracker (5-hour & weekly) ----------

function formatTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(n);
}

function formatReset(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diff = ts - Date.now();
  if (diff <= 0) return 'resets soon';
  const d = new Date(ts);
  if (diff < 24 * 60 * 60 * 1000) {
    const mins = Math.ceil(diff / 60000);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    const rel = h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
    const clock = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return `resets in ${rel} (${clock})`;
  }
  const day = d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  const clock = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `resets ${day}, ${clock}`;
}

function renderQuotaRow(label, win) {
  const pct = win?.percent ?? 0;
  const tone = pct >= 95 ? 'crit' : pct >= 75 ? 'warn' : '';
  const row = el('div', { class: 'usage-row' });
  row.append(
    el('div', { class: 'usage-row-top' }, [
      el('span', { class: 'usage-label' }, label),
      el('span', { class: `usage-val ${tone}` }, win ? `${pct}%` : '—'),
    ]),
    el('div', { class: 'usage-bar' }, [
      el('div', { class: `usage-fill ${tone}`, style: `width:${win ? pct : 0}%` }),
    ]),
  );
  const reset = formatReset(win?.resetsAt);
  if (reset) row.append(el('div', { class: 'usage-sub' }, reset));
  return row;
}

function renderTokenRow(label, bucket) {
  const b = bucket || { tokens: 0, input: 0, output: 0, cached: 0, calls: 0 };
  const calls = `${b.calls} ${b.calls === 1 ? 'call' : 'calls'}`;
  const tip = `Input: ${b.input.toLocaleString()} · Output: ${b.output.toLocaleString()} · Cached: ${b.cached.toLocaleString()}`;
  return el('div', { class: 'usage-row', title: tip }, [
    el('div', { class: 'usage-row-top' }, [
      el('span', { class: 'usage-label' }, label),
      el('span', { class: 'usage-val' }, `${formatTokens(b.tokens)} tok · ${calls}`),
    ]),
  ]);
}

function renderUsage() {
  const data = state.usage[state.profile];
  const titleEl = $('usage-title');
  const bodyEl = $('usage-body');
  if (!data) {
    titleEl.textContent = `${PROFILE_LABELS[state.profile]} usage`;
    bodyEl.innerHTML = '<span class="muted">Loading…</span>';
    return;
  }
  titleEl.textContent = data.label || `${PROFILE_LABELS[state.profile]} usage`;
  bodyEl.innerHTML = '';
  if (data.kind === 'quota') {
    bodyEl.append(renderQuotaRow('5-hour', data.fiveHour), renderQuotaRow('Weekly', data.weekly));
  } else {
    bodyEl.append(renderTokenRow('5-hour', data.fiveHour), renderTokenRow('Weekly', data.weekly));
    if (data.profile === 'gemini') {
      bodyEl.append(el('div', { class: 'usage-sub' }, 'Local agy totals (/usage in CLI for quota %)'));
    }
  }
}

async function loadUsage(refresh = false) {
  if (!token) return;
  const profile = state.profile;
  const btn = $('usage-refresh');
  if (refresh) btn.classList.add('spinning');
  try {
    const data = await api(`/usage?profile=${profile}${refresh ? '&refresh=1' : ''}`);
    state.usage[profile] = data;
    if (state.profile === profile) renderUsage();
  } catch (err) {
    if (state.profile === profile && !state.usage[profile]) {
      $('usage-body').innerHTML = `<span class="muted">${esc(err.message)}</span>`;
    }
  } finally {
    btn.classList.remove('spinning');
  }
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

// localStorage survives browser restarts (used for the chosen profile);
// sessionStorage below is for the access token.
function readLocal(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {}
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
  if (handleCommandKeys(e)) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
  deletePastePlaceholder(e);
});
input.addEventListener('input', () => {
  autosize();
  updateCommandMenu();
  pruneImages();
});
input.addEventListener('click', updateCommandMenu);
input.addEventListener('blur', closeCommandMenu);
input.addEventListener('paste', onPaste);
// Without these, a file dropped anywhere on the page would open in the tab and leave the chat.
addEventListener('dragover', (e) => hasFiles(e) && e.preventDefault());
addEventListener('drop', (e) => hasFiles(e) && e.preventDefault());
main.addEventListener('dragenter', (e) => {
  if (!hasFiles(e) || !state.current) return;
  dragDepth++;
  main.classList.add('dropping');
});
main.addEventListener('dragleave', (e) => hasFiles(e) && --dragDepth <= 0 && endDrag());
main.addEventListener('drop', onDrop);
$('new-session').onclick = newSession;
$('fork').onclick = () => state.current && forkSessionUi(state.current);
$('handoff').onclick = () => state.current && handoffSession(state.current);
$('usage-refresh').onclick = () => loadUsage(true);
for (const b of document.querySelectorAll('#profile-switch button')) {
  b.onclick = () => b.dataset.profile !== state.profile && setProfile(b.dataset.profile);
}
$('stop').onclick = () => state.current && api(`/sessions/${state.current.id}/interrupt`, {}).catch((err) => addNote(err.message, 'error'));
$('menu').onclick = () => document.body.classList.toggle('nav-open');
$('scrim').onclick = () => document.body.classList.remove('nav-open');
document.addEventListener('click', (e) => !e.target.closest('.menu') && closeMenu());
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeMenu());
$('session-list').addEventListener('scroll', closeMenu);
addEventListener('blur', closeMenu);
$('model-select').onchange = async (e) => {
  const sel = e.target;
  const profile = state.current?.profile || state.profile;
  const model = sel.value;
  sel.disabled = true;
  try {
    if (state.current) {
      await api(`/sessions/${state.current.id}/model`, { model });
      state.current.model = model;
      state.selectedModels[profile] = model;
      if (profile === 'gemini' && state.busy) {
        addNote('Model will switch on the next message.');
      }
    } else {
      await api('/settings', { models: { [profile]: model } });
      state.selectedModels[profile] = model;
    }
  } catch (err) {
    alert(`Couldn't change model: ${err.message}`);
  } finally {
    renderModelSelect();
  }
};
$('auto-allow').onchange = async (e) => {
  try {
    await api('/settings', { autoAllow: e.target.checked });
  } catch (err) {
    e.target.checked = !e.target.checked;
    alert(err.message);
  }
};

if (!token) {
  log.innerHTML = '<div class="empty">Missing access token. Open the link that <code>agent-web</code> printed in the terminal.</div>';
} else {
  setProfile(state.profile);
  try {
    const s = await api('/settings');
    $('auto-allow').checked = s.autoAllow;
    state.gemini = s.gemini;
    if (s.models) Object.assign(state.selectedModels, s.models);
    renderModelSelect();
  } catch {
    // Settings are optional; the page still works with defaults.
  }
  await loadSessions();
  setInterval(() => document.visibilityState === 'visible' && loadUsage(), 3 * 60 * 1000);
  const wanted = hash.get('s');
  if (wanted) openSession(wanted);
}
