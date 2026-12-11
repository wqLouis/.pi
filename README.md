# pi agent harness

Extensions that turn the [pi coding agent](https://github.com/earendil-works/pi)
into a self-managing, multi-agent system. Everything that takes time runs in
the background and reports back automatically — the default posture is: start
it, forget it, get pinged.

## Setup

```bash
# one-line install: clone all extensions straight into pi's extension dir
git clone --depth 1 https://github.com/wqLouis/.pi.git ~/.pi/agent/extensions
```

Start pi (or `/reload`) and the extensions are live. Browser tooling needs
playwright + chromium: run `/browser-setup` in pi, or
`bun add -g playwright && playwright install chromium`.

## Extensions

Twelve extensions, loaded from `~/.pi/agent/extensions/`:

1. **subagent** — spawn, steer, and scope background subagents.
2. **bash-timeout** — every `bash` call gets a default timeout; commands can't hang the agent.
3. **browser** — real Chromium automation; `/browser headed` opens a visible window.
4. **codemode-default** — `codemode` is active in every session by default.
5. **agent-mode** — `/tokenmaxxing` toggles a delegate-to-subagents preset (rainbow footer indicator).
6. **system-prompt-view** — `/system` shows the live system prompt + approximate token count.
7. **question** — the agent asks the user a question (choices + free text) and waits for the answer.
8. **pi-docs-section** — pi's `<docs>` prompt section only when working under a `.pi` path.
9. **tool-loadout** — the user picks the allowed tools at session start; `/tools` changes it.
10. **tool-permission** — replaces `tool_search`: loading or calling unselected tools asks the user first.
11. **prompt-rules** — standing instructions in the system prompt (currently: prefer `rg` over `grep`).
12. **tps-footer** — the footer shows the session's average response throughput, e.g. `avg 43.7 t/s`.

## 1. subagent

One tool, `subagent`, dispatching on `action`. Each subagent owns a private pi
session file and runs as a one-shot `pi --mode rpc` process, so steering truly
continues its work with full history. Model, thinking level, cwd, tools, and
system prompt come from `/subagent config` (saves immediately; the same keys
are settable non-interactively: `thinkingLevel`, `tools`, `maxSubagents`,
`autoResume`, `maxAutoResumes`, `allowTmp`).

| Action | Purpose |
|--------|---------|
| `spawn { task \| tasks[], scope? }` | Spawn one or more background subagents; each needs a unique `name` |
| `interrupt { name, message }` | Steer now: abort the in-flight turn, restart with the message (same process, full context) |
| `scope { name, scope?, clear? }` | Change edit scope live; writes outside it are blocked inside the child |
| `list` / `result { name }` / `forget { name }` | List, full transcript, delete |
| `config` | Effective config + live usage vs the limit |

Inside a child, `subagent_message { message }` bubbles progress, findings, or
blockers up to the main agent.

Key behaviors:

- **Async-first.** `spawn` returns immediately and the completion auto-bubbles
  as a real message (idle timers re-deliver anything missed). Never sleep or
  poll for subagents — when the next step depends on a result, end the turn.
- **Concurrency** is capped at `maxSubagents` (default 4; `0` disables spawning).
- **Cheap children:** no management tools inside a child, `PI_CACHE_RETENTION=long`
  for batch cache hits, and records scoped to the owning main session.
- **`/subagent`** opens the live view (`/subagent <name>` for one); lifecycle
  operations (spawn/steer/forget/scope) are agent-only, through the tool.
- **Auto-resume:** subagents interrupted by a quit resume from their session
  file when the main session is resumed (bounded by `maxAutoResumes`, default 3).

## 2. bash-timeout

Sets a default timeout on every `bash` call (10s, override with
`PI_BASH_DEFAULT_TIMEOUT`). Enforcement-only; it injects no prompt guidance.

## 3. browser

A detached daemon (`browser-server.mjs`) owns the browsers. Each agent is
bound to exactly one browser — calls are serialized per session, so the first
caller launches and the rest reuse it; parallel subagents keep separate
browsers. The daemon dies with the owning pi process (it watches `--owner-pid`),
so no chromium is left behind.

| Tool | Purpose |
|------|---------|
| `browser_open { url }` | Navigate (http/https/file), return URL + title |
| `browser_eval { script }` | Run JS in the page — the main way to drive it |
| `browser_close` | Close this agent's browser (daemon stays up) |

Commands:

```text
/browser-setup [force]     # install playwright + chromium (alias /playwright-setup)
/browser headed|headless   # display mode; headed opens a visible window
/browser                   # report the current mode
```

The display mode is daemon-wide, persists in `~/.pi/agent/browser/mode.json`,
and is passed to the daemon at startup (`--headed`). Switching restarts any
open browser. A headed launch needs a display (X11/Wayland); on a headless
machine the command reports the failure and reverts to headless.

## 4. codemode-default

Activates `codemode` on every `session_start` (idempotent; respects explicit
`--tools` selections; `PI_CODEMODE_DEFAULT=0` disables it). With
`"codemode": { "mode": "only" }` in settings, the model reaches tools only by
writing scripts: one script per step, independent calls in parallel with
`Promise.allSettled`, large results filtered in-script.

## 5. agent-mode

`/tokenmaxxing` toggles an opt-in boost (off by default): a three-rule preset
tells the main agent to delegate general work to parallel, named subagents
and stay in charge of integrating their output. Stored as a session entry, so
it survives resume, reload, and compaction. While on, the footer shows an
animated rainbow `token maxxing` beside the thinking level.
`/tokenmaxxing on|off|status`.

## 6. system-prompt-view

`/system` shows the system prompt the agent actually runs with (gray text
above the editor) plus an approximate token count, refreshed before every
run. `/system on|off` toggles, `/system tokens` notifies the count,
`/system full` writes the whole prompt to a temp file.

## 7. pi-docs-section

Removes pi's `<docs>` system-prompt section unless the working directory is
under a `.pi` path (`auto` is the default). `/pi-docs` shows status;
`/pi-docs always|never|auto` stores the choice in `~/.pi/agent/pi-docs.json`
(env override: `PI_DOCS_SECTION`). The transform runs in `context_with_system`,
so pi's transcript sections and the prompt cache stay intact. Other extensions
contribute structured parts instead of forcing a whole prompt: `agent-mode`
adds a `token_maxxing` section, `prompt-rules` adds `<rules>` bullets.

## 8. tool-permission

Registers `tool_search`, **replacing pi's built-in** one (disable the built-in
with `"extensions": ["-builtin:tool-search"]` in settings). Discovery is the
same — find tools the session does not have — but loading goes through the
user: tools the session can already reach are reported without asking, every
other match triggers a confirmation, and `tool_call` handlers gate calls to
tools outside the selected list. Outside the TUI (print/rpc, subagents) there
is no one to ask, so matches load automatically.

## 9. prompt-rules

Appends short standing rules to the system prompt's `<rules>` section through
`before_agent_start` + `systemPromptOptions.promptGuidelines`, so pi's section
machinery and the prompt cache keep working. Currently one rule: prefer `rg`
(ripgrep) over `grep` for searching file contents. Add more to the `RULES`
list in the file.

## 10. tps-footer

Replaces the footer with an equivalent one appending the session's average
response throughput (total output tokens / total response duration, from
pi's stored `durationMs` — so it survives restarts, resumes, and branches):

```text
↑12.4k ↓3.2k $0.042 8.1%/200k avg 43.7 t/s      gpt-5.6-luna • high
```

Note: `agent-mode` installs its own footer (the rainbow) while the boost is
on — the two are alternative footers.

## Environment variables

| Variable | Effect |
|----------|--------|
| `PI_BASH_DEFAULT_TIMEOUT` | Default bash timeout in seconds (default `10`) |
| `PI_CODEMODE_DEFAULT` | `0`/`false`/`no` disables automatic `codemode` activation |
| `PI_DOCS_SECTION` | `always`/`never`/`auto` — when to include pi's docs section |
| `PI_SUBAGENT_DEPTH` / `PI_SUBAGENT_ID` / `PI_SUBAGENT_SCOPE` | Set on subagent processes (depth guard, browser session id, edit scope) |
| `PI_SUBAGENT_MAX_SUBAGENTS` | Override the subagent concurrency limit (default `4`; `0` disables spawning) |
| `PI_SUBAGENT_SCOPE_BLOCK_TMP` | `1` = block scoped subagents from writing to the temp dir (default: allowed) |
| `PI_SUBAGENT_TOOLS_SET` | Set when a subagent has an explicit tools list; skips default codemode activation in the child |
| `PI_CACHE_RETENTION` | Prompt-cache retention for children (the harness sets `long`) |
| `PI_PROMPT_CACHE_KEY` | Prompt-cache key for children, one per main session (best-effort — pi derives its own key from the session id) |
| `PI_BROWSER_IMPORT` | Absolute path to a playwright entry file (override) |
| `PI_BROWSER_DAEMON_FILE` | Absolute path to `browser-server.mjs` |
| `PI_BROWSER_GLOBAL_DIR` | Extra global node_modules dir to scan for playwright |
