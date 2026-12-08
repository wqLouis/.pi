# pi agent harness

## Setup

```bash
# one-line install: clone all extensions straight into pi's extension dir
git clone --depth 1 https://github.com/wqLouis/.pi.git ~/.pi/agent/extensions
```

Then start pi (or `/reload`) and the tools are live (playwright and chromium
are installed automatically by `/playwright-setup` inside pi). Commands run in
pi's TUI: `/subagent`, `/playwright-setup`.

## Extensions

A set of extensions that turn the [pi coding agent](https://github.com/earendil-works/pi) into a
self-managing, multi-agent system. Thirteen extensions, loaded from
`~/.pi/agent/extensions/`:

1. **subagent** — the agent spawns, steers, and scopes subagents that work for it.
2. **bash-timeout** — commands can't hang the agent forever.
3. **playwright-browser** — the agent (and its subagents) drive a real browser.
4. **command-code-provider** — Command Code's OpenAI/Anthropic-compatible provider endpoint.
5. **codemode-default** — `codemode` is active in every session by default.
6. **agent-mode** — the token maxxing boost: `/tokenmaxxing` toggles a delegate-to-subagents preset, shown as a rainbow beside the thinking effort.
7. **codemode prompt patch** — the codemode tool prompt tells the model to prefer codemode over single tool calls.
8. **system-prompt-view** — `/system` shows the live system prompt in gray TUI text plus an approximate token count.
9. **web-search** — `web_search` / `web_fetch` backed by DeepSeek's Search & Fetch API or EXA.
10. **question** — the agent asks the user a question (choices + free text) and waits for the answer.
11. **pi-docs-section** — pi's `<docs>` system-prompt section only when the session works under a `.pi` path.
12. **bgjobs** — long shell commands run in the background and call the agent back when they finish.
13. **tool-permission** — replaces the built-in `tool_search`: loading a tool the agent does not have asks the user first.

Each extension auto-loads on pi start (or `/reload`); every tool below is
available to the main agent, and subagents get the browser tools and the bash timeout too.

## Design: async-first, work as much as possible

This harness is built to be **long-running and high-throughput**: the agent
should never idle waiting on something while it can still be doing work.
Everything that takes time is pushed to the background and reports back
automatically:

- `subagent` (action `"spawn"`) — delegate and move on; **every spawn is asynchronous** and the
  completion **auto-bubbles** as a real message with the subagent's full final response.
  Do not sleep or poll for subagents; the harness wakes the agent when each finishes.
- `subagent` (action `"interrupt"`) — steering is immediate: it kills the subagent's in-flight turn
  and restarts it with your message; keep working and get pinged when it finishes.
- `bgjob_start` — run a long command in the background (build, test suite, dev server);
  the tool returns immediately and the completion **auto-bubbles** as a real message with
  the exit code and the tail of the output. Do not sleep or poll for a job.
- **Idle timers** re-deliver anything that was missed (reloads, busy turns)
  at session start / turn end / every 30s — no notification is ever lost.
- Busy-safe pushes: every notification passes `deliverAs: "steer"`, so it
  lands in the chat thread immediately.

The default posture is: start it, forget it, get pinged. Subagents themselves
run the same way, so the whole tree fans out into background work and results
flow back to the top.

---

## 1. subagent — spawn, steer, scope

One generic subagent type (model chosen by the user via `/subagent model`),
each owning a private pi session file. Every turn runs a one-shot pi process
against that session, so steering truly continues its work with full history.

The extension is a folder project (`subagent/`): `index.ts` (wiring), `tools.ts`
(the single `subagent` tool and its action handlers), `spawn.ts` (the spawn
executor), `tool-groups.ts` (loadout
units), `command.ts`, `runtime.ts` (process registry, notify, resume), `config.ts`
+ `constants.ts` + `types.ts`, `models.ts` (thinking levels), `records.ts` /
`scope.ts` / `state.ts` (persistence + enforcement), `prompts.ts`, `usage.ts`,
`child.ts` (in-subagent hooks), `backends/pi.ts` (process spawner), and `ui/`
(settings panel, pickers).

There is **one tool**, `subagent`, dispatching on `action`:

| Action | Purpose |
|--------|---------|
| `spawn { task?, name?, tasks?, prefillReads?, scope? }` | Spawn subagent(s): one background subagent, or pass `tasks: [{ task, name, scope? }]` for parallel subagents. Provide **exactly one** of `task`/`tasks`, and a unique `name` for every subagent. Model, thinking level, cwd, tools, and system prompt come from the user's configuration |
| `interrupt { name, message }` | Steer a subagent now: kills its in-flight turn (or starts a fresh turn if idle) and immediately restarts it with the message (full context preserved) |
| `scope { name, scope?, clear?, allowTmp? }` | Change a subagent's edit scope — **live**, even while it is running; `clear: true` restores unrestricted writes |
| `list` | Running/finished subagents: name, model, usage, latest output |
| `result { name }` | Full transcript: task, steering messages, tool activity, outputs |
| `forget { name }` | Interrupt a subagent, then delete it and its session (no error is reported back) |
| `config` | Effective config: model, thinking level, system prompt, cwd, tools, limit + live usage |

Inside subagents, a separate bubble tool stays:

| Tool | Purpose |
|------|---------|
| `subagent_message { message }` | Bubble-up tool (only inside subagents): send progress, findings, questions, or blockers to the main agent |

Key behaviors:

- **Never sleep for subagents** — `spawn` returns immediately and the
  harness auto-bubbles the completion; the tool description and guidelines
  explicitly tell the agent not to sleep, poll, or wait for subagents. When the
  next step depends on a result, the agent is told to **end its turn** with a
  short summary of what is in flight: the completion message wakes it up and it
  continues from there. Sleeping or polling would only burn the main context.
- **Forget is quiet** — the `forget` action (and `/subagent forget`) interrupts a
  running subagent first (its in-flight turn is aborted over the RPC channel)
  and deletes the files afterwards. The run is marked as intentionally stopped
  before the process goes down, so no error notification bubbles up to the main
  agent and the forgotten record does not come back from the dead.
- **Per-task edit scope** — Every spawn can supply its own file or directory scope. The harness blocks `write` and `edit` calls outside the assigned scope, preventing parallel subagents from colliding.
- **Cheaper children, better cache hits** — four things make a batch of
  subagents cheaper and more cache-friendly:
  1. **A child gets no management tools.** A subagent cannot spawn subagents, so
     the `subagent_*` tools are not registered inside a child: their
     descriptions would only add characters to the child's system prompt.
     The child keeps `subagent_message` (its bubble channel).
  2. **Auto prefill.** The files the main agent just read are injected into the
     child's first message (the `<shared-context-prefill>` block), so the child
     does not spend tokens reading them again — and every child of the batch
     gets the *same* prefix, which is what the provider cache keys on. Turn it
     off with `/subagent config autoPrefill no`; name files explicitly with
     `prefillReads` to override it.
  3. **One cache key per batch.** Every child of a main session is started with
     `PI_PROMPT_CACHE_KEY` (a key derived from the main session), so the
     provider routes them to the same cache slot instead of one slot per child.
     This needs the `PI_PROMPT_CACHE_KEY` patch from section 7.
  4. **Long cache retention.** Children run with `PI_CACHE_RETENTION=long`, so
     the shared prefix stays cached (24h on providers that support it) instead
     of expiring in minutes. Set `PI_CACHE_RETENTION` yourself to override.
- **Session-scoped listing** — Subagent records and the `list` action are isolated to the current main session; one session cannot see another session's agents.
- **Edit scope** — `scope` limits a subagent's writes to a directory or file
  list (reads stay unrestricted). Enforced *inside* the subagent process via a
  `tool_call` hook: `write`/`edit` targeting out-of-scope paths are blocked
  with a clear reason, so parallel subagents never collide.
- **Live scope changes** — the scope is mirrored to a small side file (`<id>.scope`)
  that the child re-reads before every `write`/`edit`. The `scope` action updates it,
  so the main agent can widen or narrow a running subagent's scope **without a
  restart** (e.g. hand a collided subagent an extra shared file, then lock it back
  down). `clear: true` removes the scope and restores unrestricted writes.
- **Interrupt & steer** — subagent processes run pi in **RPC mode**, so
  the `interrupt` action issues pi's real `abort` command: the in-flight tool call
  (including a running bash command) and streaming are cancelled, then the
  `[emergency] <message>` is submitted as the next prompt to the **same process**
  (full in-process context preserved; no restart). The run's normal completion
  handler then finalizes and announces the new turn's result. If the process has
  no live control channel (or abort fails), it falls back to SIGTERM/SIGKILL and a
  fresh turn; orphaned processes are stopped by pid first.
- **RPC transport** — each turn's child is launched as `pi --mode rpc` and the
  prompt is sent as a `prompt` command on stdin (the event stream parsed is the
  same as `--mode json`, so usage/output/bubbles are unchanged). The control
  channel is what makes graceful abort-and-continue possible; the child is shut
  down by closing stdin once a turn settles with no continuation queued.
- **Thinking level is user-configured** — the spawn tool does not take a
  model/thinking parameter; it only takes tasks (and prefill reads / scope).
  `/subagent config` sets the **thinking level** (`off` … `max`, passed to the
  child as `--thinking`); the panel lists only the levels the selected model
  supports (`getSupportedThinkingLevels` from `@earendil-works/pi-ai`).
- **Concurrency limit** — at most `maxSubagents` subagents (default 4) run at
  once. Configure with `/subagent config maxSubagents N`. A limit of **0
  disables spawning**: a spawn is refused.
- **Limits visible to every agent** — the `config` and `list` actions
  report live usage vs the limit (`maxSubagents`); the spawn tool refuses to
  exceed it with a clear reason.
- **Named subagents** — every spawn requires a short, unique `name` (single `name` or `tasks[].name`); it is the only handle used by users and agents, in listings, completion notifications, and the `interrupt` / `result` / `forget` actions (exact name or unique prefix). The internal id is never shown and exists only for session-file management.
- **Bubble channel** — `subagent_message` inside a child is
  emitted as `{"type":"subagent_bubble",...}` JSON lines on the child's
  **stderr**. Pi takes over `process.stdout` in non-interactive modes (`json`,
  `print`, `rpc`) and redirects extension writes to stderr, so writes to stdout
  never reach the parent. The parent parses both stdout and stderr; keep the
  child bubble write on stderr.
- **Auto-bubbled completions** — when a background subagent finishes, a **real
  user message** (`sendUserMessage`) auto-bubbles into the agent's final turn
  (and triggers one even when idle). If a push was missed (e.g. extension
  reloaded mid-run), a flusher re-delivers it at session start / turn end /
  every 30s.
- **`/subagent` command + settings panel** — a management-only command: `list`,
  `view [name]` (live, markdown-rendered transcript overlay with scrolling,
  tool-call cards, follow mode, and Esc to close), `result <name>`,
  `interrupt <name> <msg>`, `scope <name> <path|none>`, `forget <name>`,
  `model [provider/id]` (pi's built-in model selector), and `config`.
  `/subagent config` with no arguments opens an interactive panel where every
  change **saves immediately** (no Ctrl+S): pi model picker (Tab toggles scoped
  models), thinking level for the selected model, a **Subagent tools** checklist,
  `maxSubagents` (`0` disables spawning), `allowTmp`, `autoPrefill`,
  `autoResume`, `maxAutoResumes`, plus the current cwd/scope. The same keys are
  settable non-interactively: `thinkingLevel`, `tools`, `maxSubagents`,
  `autoPrefill`, `autoResume`, `maxAutoResumes`, `scope`, `allowTmp`.
  Subagents are spawned by the agent through the spawn tool, not from this
  command.
- **Per-subagent tools** — `/subagent config` includes a **Subagent tools**
  checklist (also `/subagent config tools read,bash,edit`, `tools all`, or
  `tools reset`). Core tools toggle one by one; an extension's tools are one
  unit, so a child gets all of an extension's tools or none. The
  comma-separated list is stored as `tools` in `subagent-config.json`, passed to
  children as `--tools`, and reported by the `config` action. Unset means the
  child inherits its normal default tools. Changes apply to newly spawned
  subagents.
- **Session-based context + auto-resume** — each subagent's private pi session file is
  the durable store of its context. Records are scoped to the owning main session and
  record that session's file, so when the main session is resumed (`--continue`/`--resume`
  or `/reload`) every subagent that was interrupted by a quit is **automatically resumed**
  from its session file with a "continue where you left off" prompt. Bounded by
  `maxAutoResumes` (default `3`); disable with `/subagent config autoResume no`. If pi was
  hard-killed and left an orphan child, the live pid is detected, stopped, and replaced on
  resume.

## 2. bash-timeout — no more hung commands

`bash-timeout.ts` enforces a default timeout on every `bash` call so a command
can't hang the agent forever. It is **enforcement-only**: it sets the timeout
silently (default 10s, override with `PI_BASH_DEFAULT_TIMEOUT`) and injects no
system-prompt guidance.

## 3. playwright-browser — real browser automation

The browser lives in a **detached daemon process** (`browser-server.mjs`). Each
client (main agent or subagent) gets its own session/page, so parallel
subagents don't collide.

**The browser dies with pi.** The daemon is told which pi process owns it
(`--owner-pid`, the *main* pi process, so a finished subagent turn does not kill
the main agent's browser) and watches it every few seconds. When that process
goes away — a clean quit, a session switch, or a hard kill that never runs the
shutdown hooks — the daemon closes every browser it holds, removes its state
file and exits. `session_shutdown` (quit, `/reload`, `/new`, `/resume`,
`/fork`) also stops the daemon directly. A stale daemon from an older version
is killed and replaced on the next browser call.

| Tool | Purpose |
|------|---------|
| `browser_open { url }` | Navigate (http/https/file), returns URL + title |
| `browser_eval { script }` | Run JS in the page, get stringified result — the main way to drive a page (read text, query the DOM, click, fill inputs, scroll) |
| `browser_close` | Close this session's page (daemon stays up) |

Only these three tools are exposed: the browser is a shared daemon, so the
agent drives pages through `browser_eval` instead of a family of narrow tools.
The daemon itself was trimmed to the routes these tools need (`/open`,
`/eval`, `/close`, plus `/status` for the health check).

Plus **`/playwright-setup`** — a user command that installs playwright +
chromium (`bun add -g playwright && playwright install chromium`, with a
verified headless launch) and reports status, with a `force` flag.

---

## 4. commandcode — Command Code models

`commandcode/index.ts` registers Command Code as the `commandcode` provider:

- OpenAI-compatible models use `https://api.commandcode.ai/provider/v1/chat/completions`.
- Claude models use the Anthropic-compatible `https://api.commandcode.ai/provider/v1/messages`
  endpoint automatically.
- The bundled catalog (`commandcode/models.ts`) is refreshed at runtime from
  `https://api.commandcode.ai/provider/v1/models`, so newly published models
  appear without an update.

Set `COMMAND_CODE_API_KEY` before starting pi (or use `/login`), then select a
model such as `commandcode/claude-sonnet-5-5` or
`commandcode/gpt-5.6-luna` with `/model`. API keys are never stored in this
repository.

**Prompt caching.** Claude models declare a `promptCache` lifetime
(5 minutes short, 1 hour long) and receive Anthropic `cache_control` markers,
so pi's cache warmer can keep their prefix alive between requests. On the
OpenAI-compatible path, long retention sends `prompt_cache_retention: "24h"`
and, via the `PI_PROMPT_CACHE_KEY` patch in section 7, the `prompt_cache_key`
that lets a subagent batch share one cached prefix; those models keep
provider-side prefix caching rather than declaring a lifetime, because their
cache lifetime is unpublished and a one-token replay is not safe for every
reasoning model. Cache warming only spends tokens when pi expects to save at
least $0.05; disable it with `"cacheWarming": "off"` in settings.

## 5. codemode-default — codemode on by default, and recommended

pi registers `codemode` inactive. `codemode-default.ts` activates it on every
`session_start` (including `/reload`), so scripts can call the other tools,
run calls in parallel, and reach classifier/image models without extra flags.
It is idempotent, respects explicit `--tools`/`--no-tools` selections and plain `defaultTools` lists that omit it, and can be disabled for one process with `PI_CODEMODE_DEFAULT=0`.

The canonical setting is also present in `~/.pi/agent/settings.json`:

```json
{
  "defaultTools": ["+codemode", "+tool_search"],
  "codemode": { "mode": "only" }
}
```

**Every tool call goes through codemode.** With `codemode.mode: "only"`, pi
omits the declarations of active `direct` tools from the model's request, and
the `codemode` description lists every callable tool instead — so the model
reaches `read`, `bash`, `edit`, and the rest only by writing scripts. The
`model-only` tools stay declared: `codemode` itself, `tool_search` (see
section 12 — discovery that loads tools the agent does not have, with the
user's approval), and the `question` extension.

**The system prompt says so.** The extension adds a `codemode` section to the
structured system prompt:

> Do all tool work through the codemode tool: one script per step, independent calls in
> parallel with `Promise.allSettled`, and large results filtered inside the script so only
> what you need reaches your context.

In `only` mode the model cannot make a direct call anyway (the tools are not
declared), so the section only carries the script habits that still matter.

## 6. agent-mode — the token maxxing boost

`agent-mode.ts` implements an opt-in **boost**, not a mode you pick from a list.
It is off by default and toggled with `/tokenmaxxing`. While on, a short preset
tells the main agent to delegate general work to subagents and keep its own
context clean; while off, pi behaves normally.

**The preset is three short rules.** It does not restate tool habits — those
live in the tools' own prompt guidance (codemode scripts, background jobs,
subagent usage) — it only says:

1. Use subagents for general tasks; delegate instead of doing it yourself.
2. Spawn independent subagents in parallel, each with a unique name, a clear
   task, and the files it may touch.
3. Stay in charge: check what each subagent produced and integrate or correct
   it.

The boost is stored as a `token-maxxing` custom session entry, so it follows the
active branch and is restored silently on resume/reload. It is **kept across
compaction** — only an explicit toggle changes it.

**The indicator sits beside the thinking effort.** While the boost is on, the
extension replaces the footer with one that appends an animated **rainbow**
`token maxxing` right after the model's `model • thinking-level` readout (e.g.
`ox-alpha-free • high • token maxxing`). The rest of the footer (cwd line, usage
/ cost / context stats, extension statuses) is preserved. While off, pi's
default footer is used unchanged.

Commands:

```text
/tokenmaxxing            # toggle the boost
/tokenmaxxing on|off     # set it explicitly
/tokenmaxxing status     # show whether it is on
```

## 7. codemode prompt patch — shared prompt-cache key for subagent batches

`tools/patch-codemode-prompt.mjs` edits the installed pi package so the
provider prompt-cache key can be overridden with `PI_PROMPT_CACHE_KEY`. pi
derives that key from the session id, so every subagent would land in its own
cache slot; the subagent extension passes one shared key per batch instead
(see section 1), letting a batch reuse a single cached prefix.

pi is installed globally, so an update overwrites the patch — rerun the script
afterwards:

```bash
node tools/patch-codemode-prompt.mjs            # apply (idempotent)
node tools/patch-codemode-prompt.mjs --revert   # undo
```

The script finds the package through the `pi` binary on `PATH`, or takes an
explicit package directory as its first argument.

(An earlier revision also patched the codemode tool prompt to prefer codemode
over single tool calls. That was dropped: with `codemode.mode: "only"` the
model has no direct tool calls to prefer anything over.)

## 8. system-prompt-view — see the live system prompt

`system-prompt-view.ts` shows the system prompt the agent is actually running
with, as gray text above the editor, together with an approximate token count
(characters / 4).

```text
/system            # toggle the widget
/system on|off     # show or hide it
/system tokens     # notify the approximate token count
/system full       # write the whole prompt to a temp file and report the path
```

The prompt is refreshed before every run, so the widget always matches the next
request. The widget shows a short preview (first lines); `/system full` writes
the complete prompt to `/tmp/pi-system-prompt-<timestamp>.md`.

## 9. web-search — search and fetch the live web

`web-search.ts` registers two tools backed by the same providers:

| Tool | Purpose |
|---|---|
| `web_search { query, count?, provider?, includeContent?, context? }` | Ranked web results with title, url, snippet, optional page content |
| `web_fetch { url, provider? }` | One page as Markdown |

**Providers**

- **deepseek** — DeepSeek's own [Search & Fetch API](https://api-docs.deepseek.com/guides/search/):
  `POST /v1/tools/search` and `POST /v1/tools/fetch`. The key comes from the
  `deepseek` provider configured in pi, `DEEPSEEK_API_KEY`, or an `exa`/`deepseek`
  entry in `~/.pi/agent/auth.json`. The search query supports the DeepSeek
  operators `site:`, `-site:`, `lang:`, `after:`, `before:`, `"exact phrase"`
  and `-`; `context` passes the original question for better query
  understanding.
- **exa** — EXA's search API (`POST https://api.exa.ai/search`) and contents
  API (`POST https://api.exa.ai/contents`). The key comes from `EXA_API_KEY` or
  an `exa` entry in `~/.pi/agent/auth.json`.

```text
/web-search                      # provider status (which keys are found)
/web-search provider auto|deepseek|exa
/web-search test <query>         # run a search and list the hits
```

The pinned provider is stored in `~/.pi/agent/web-search.json`; `auto` (the
default) uses the first provider with a key, deepseek before exa.

## 10. pi-docs-section — pi docs only where they belong

pi's system prompt always carries a `<docs>` section pointing at pi's own
documentation (README, `docs/`, `examples/`). In an ordinary project that is
noise, so `pi-docs-section.ts` removes it from the request unless the working
directory is under a `.pi` path (`~/.pi/agent/extensions`, a project with a
`.pi/` directory, …).

```text
/pi-docs                # status: shown / hidden, mode, cwd
/pi-docs always|never|auto
```

`auto` (the default) means "show it under a `.pi` path". `PI_DOCS_SECTION=always|never|auto`
overrides it from the environment; the command stores the choice in
`~/.pi/agent/pi-docs.json`.

**How it works.** The extension transforms the request in the
`context_with_system` hook and drops the `docs` entry from the system message's
section map. The transcript keeps pi's structured sections untouched, so the
tool-patch mechanism and the prompt cache keep working.

This is also why the other extensions no longer force a system prompt: a
forced prompt (`return { systemPrompt }`) replaces the whole header and would
bring the docs section back. They now contribute structured parts instead:

| Extension | Contribution |
|---|---|
| `agent-mode` | a `token_maxxing` section |

## 11. bgjobs — background jobs that call back

`bgjobs/` runs shell commands in the background and **calls the agent back**
when they finish: the completion arrives as a real user message with the exit
code and the tail of the output, so the agent never has to poll a long command.

| Tool | Purpose |
|---|---|
| `bgjob_start { command, name?, cwd?, timeout? }` | Start a background job; returns immediately with a job id. The harness notifies the agent when it ends |
| `bgjob_list {}` | The session's jobs: name, id, state, exit code, runtime (finished jobs are gone) |
| `bgjob_output { job, lines? }` | The tail of a running job's log (stdout + stderr) |
| `bgjob_kill { job }` | Stop a running job (its whole process group) |

```text
/bgjobs              # list all jobs
/bgjobs results      # list the result logs of finished jobs
/bgjobs show <job>   # show a job's output (a job name, or a result log path)
/bgjobs kill <job>   # stop a running job
/bgjobs kill-all     # stop every running job
```

Key behaviors:

- **Never poll** — `bgjob_start` returns immediately; the completion callback
  carries the exit code and the output tail. A missed callback (reload, busy
  turn) is re-delivered by the idle timer, so no result is ever lost.
- **Transient jobs, lasting results** — a job is not stored: right after the
  completion callback is delivered, its record, exit file and wrapper script
  are deleted. What *is* kept is the **result log**: the full output moves to
  `<tmp>/pi-bgjobs/results/<name>--<id>.log` and the callback hands the agent
  that path, so the whole log can still be read (`cat`, `grep`, `tail`) —
  or through `bgjob_output <path>` — long after the job is gone. The store
  lives in the temp directory, never in the agent's own state directory, and
  result logs are dropped after 24 h.
- **Jobs outlive pi** — each job runs in its own process group with stdout and
  stderr redirected straight into its log file, so it keeps running (and keeps
  logging) when pi quits. A later session **adopts** the jobs that are still
  running and reports them when they end.
- **Exit codes survive** — the job runs through a small wrapper script that
  records the command's exit code in a file, so even a job that outlived its
  pi process reports *how* it ended (the agent sees `failed (exit code 3)`).
- **Session-scoped** — the job state lives in
  `<tmp>/pi-bgjobs/<session>/`; one session never sees another's jobs. The
  result logs are shared (their file name carries the job name and id), so a
  later session can still read what an earlier one produced.
- **Safety nets** — an optional `timeout` kills a job that never ends
  (`timed out after 60s`), and `bgjob_kill` stops a whole process group.

## 12. tool-permission — tool loading asks the user

`tool-permission.ts` registers a tool named `tool_search`, which **replaces
pi's built-in** one (pi swaps a registered tool for the built-in of the same
name). Because of that swap, the built-in `tool-search` extension must be
disabled so only this one loads — add `"extensions": ["-builtin:tool-search"]`
to `~/.pi/agent/settings.json`. (Codemode's `searchTools()` is unaffected: it
imports the BM25 ranker directly, not through the extension.) The discovery job
is the same — find tools the session does not have and load them — but loading
now goes through the user:

- The search scores the tool catalog (name + description) against the query.
- Matches the session can already reach (active tools, or tools callable from
  codemode scripts) are reported without asking.
- Every other match triggers a **confirmation** listing the tools and their
  descriptions; only approved ones are activated, recorded in the transcript
  like any other tool change.
- If the user declines, the result tells the agent not to retry and to find
  another way.
- Outside the TUI (print/rpc, subagents) there is no one to ask, so matches
  load automatically — the built-in behavior.

## Environment variables

| Variable | Effect |
|----------|--------|
| `COMMAND_CODE_API_KEY` | Command Code Provider API key |
| `PI_BASH_DEFAULT_TIMEOUT` | Default bash timeout in seconds (default `10`) |
| `PI_CODEMODE_DEFAULT` | `0`/`false`/`no` disables automatic `codemode` activation |
| `DEEPSEEK_API_KEY` | Key for the DeepSeek Search & Fetch API (falls back to the configured `deepseek` provider) |
| `EXA_API_KEY` | Key for the EXA search and contents APIs |
| `PI_DOCS_SECTION` | `always`/`never`/`auto` — when to include pi's docs section in the system prompt |
| `PI_SUBAGENT_DEPTH` / `PI_SUBAGENT_ID` / `PI_SUBAGENT_SCOPE` | Set on subagent processes (depth guard, browser session id, edit scope) |
| `PI_SUBAGENT_MAX_SUBAGENTS` | Override the pi subagent concurrency limit (default `4`; `0` disables pi subagents) |
| `PI_SUBAGENT_SCOPE_BLOCK_TMP` | `1` = block scoped subagents from writing to the temp dir (default: allowed) |
| `PI_SUBAGENT_TOOLS_SET` | Set by the parent when a subagent has an explicit tools list; skips default `codemode` activation in the child |
| `PI_CACHE_RETENTION` | Prompt-cache retention for child processes: the harness sets `long` so a batch's shared prefix stays cached |
| `PI_PROMPT_CACHE_KEY` | Prompt-cache key for child processes: the harness sets one key per main session so a batch shares a cache slot (needs the patch from section 7) |
| `PI_BGJOBS_DIR` | Root directory for background-job state and result logs (default `<tmp>/pi-bgjobs`) |
| `PI_PLAYWRIGHT_IMPORT` | Absolute path to a playwright entry file (override) |
| `PI_BROWSER_DAEMON_FILE` | Absolute path to `browser-server.mjs` |
| `PI_PLAYWRIGHT_GLOBAL_DIR` | Extra global node_modules dir to scan for playwright |

## Architecture notes

- **Async-first, never blocked** — spawns and steering
  all return immediately; completions auto-bubble as real messages (idle timers
  guarantee delivery). Completion messages contain the subagent's full final response.
- **Nothing destructive** — memory drops rewrite only the LLM context; the
  session files (main and subagent) always hold the full history.
- **State survives** — memory drops and subagent records
  persist, so they survive restarts, `/reload`, and branching.
- **Isolated enforcement** — edit scope lives in the subagent process itself;
  the browser lives in its own daemon with per-client sessions.
- **Realtime by design** — completion/bubble notifications and memory nudges
  are pushed into the running agent (`sendUserMessage` + `steer`, so they
  interrupt the current stream and trigger a turn when idle) — not queued
  behind the next user input.
