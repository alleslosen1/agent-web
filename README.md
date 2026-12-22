# agent-web

A local web UI for your **Claude Code** and **Antigravity (Gemini)** CLI sessions.
Switch between **Claude** and **Gemini** tabs in the sidebar to browse history and
keep chatting from the browser, with replies, tool calls, and permission prompts
streamed live.

## Run

```
agent-web            # starts on http://127.0.0.1:7878 and opens your browser
agent-web --port 9000 --no-open
```

The printed link carries an access token. The server only listens on `127.0.0.1`.

## Using it

- Pick a session on the left, or **+ New** to start one in a folder.
- Use the **model selector** next to **Auto-allow** in the top bar to switch
  models for either Claude or Gemini (applies to the open conversation and new
  sessions).
- Type a message and press Enter. Claude runs on this machine with your normal
  Claude Code settings, permissions and CLAUDE.md files.
- When Claude needs approval, the page shows **Allow / Always allow / Deny**.
  **Auto-allow** in the top bar is on by default and approves every tool call;
  untick it to be asked before each one.
- Start a message with `!` to run a shell command directly in the session folder
  (Git Bash if installed, otherwise cmd; override with `AGENT_WEB_SHELL`).
  Its output is shown on the page only; the model does not see it.
- **Stop** interrupts the active model or a running `!` command.
- Right-click a conversation in the sidebar (long-press on touch screens) to rename
  or delete it. Renaming works like `/rename` in the terminal; deleting removes the
  session permanently.
- Drag files or folders from File Explorer onto the chat to insert their full paths.
  Browsers don't reveal where a dropped file lives, so agent-web looks it up among
  the items selected in open Explorer windows, plus the Desktop and Downloads.
- Type `/` at the start of a message for a menu of the slash commands and skills
  available in that conversation's folder (filter by typing, arrows to move, Tab to
  fill in, Enter to run a command that takes no arguments, Esc to close).
- Paste an image (e.g. a screenshot) to attach it: it shows as `[Image #1]` in the
  message box with a thumbnail above, and is sent with the message. Large images
  are scaled down to the size the model uses.
- Long pastes collapse to `[Pasted text #1 +42 lines]` in the message box, like the
  terminal, and are sent in full.

## Gemini tab (Antigravity CLI)

The **Claude / Gemini** switch at the top of the sidebar switches between your
signed-in **Claude Code** CLI (`src/providers/claude.js`) and your signed-in
**Antigravity** (`agy`) CLI (`src/providers/gemini.js`) — no API key required.

- Each tab shows its own conversation list (Claude sessions from `~/.claude/projects`,
  Gemini sessions from `~/.gemini/antigravity-cli`), and conversations stay in sync
  with `claude --resume` and `agy --resume`.
- Optional environment overrides for the Gemini tab: `AGY_MODEL` (defaults to your
  `agy` CLI default), `AGY_EFFORT` (`low`, `medium`, `high`, `xhigh`, `max`), and
  `AGENT_WEB_AGY` (custom path to `agy`).
- **Auto-allow** runs `agy` with `--dangerously-skip-permissions` when checked, or
  `--sandbox` when unchecked.
- **Fork conversation:** Click **Fork** in the top bar (or right-click any
  conversation in the sidebar) to branch it — Claude performs a native transcript
  fork (`forkSession`), while Gemini prepares a fresh branch pre-filled with a
  compact context brief.
- **Continue in Gemini / Claude relay:** Click **→ Gemini** / **→ Claude** in the
  top bar (or right-click any conversation in the sidebar) to prepare a compact
  handoff brief (active request, project memory notes, recent files/tool state,
  and `git status`) in a new session on the other tab — ready to review or send.
- **Usage tracker:** The footer at the bottom of the left sidebar tracks 5-hour
  and weekly quota bars + reset countdowns for both Claude and Gemini (`agy`).

Conversations continued here are saved to the same session files, so
`claude --resume` / `agy --resume` in a terminal picks them up. Don't use a session
in the terminal and the web page at the same time.

## Install

Requires Node.js 20+ and Claude Code and/or Antigravity CLI (`agy`) signed in on the machine.

```
npm install -g github:alleslosen1/agent-web
```

Or from a local clone: `npm install` then `npm link`. `npm uninstall -g agent-web`
removes the command again.
