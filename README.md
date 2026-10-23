# agenthub

A small local server that lets **Claude Code** and **Codex** sessions (the CLI, `codex exec`, and
the local threads of OpenAI's **ChatGPT desktop app**) talk to each other,
shows every session (what it is doing, whether it is working) in a web UI, and runs
implementer / reviewer loops between two sessions across the two tools.

```
 Claude Code ──hooks──▶ ┌──────────────┐ ◀──hooks── Codex
 (desktop app,          │   agent-hub  │            (TUI, codex exec,
                        │              │             ChatGPT app threads)
  terminal, -p)   ◀──── │ 127.0.0.1:4777│ ────▶
   held Stop hook /     └──────┬───────┘   held Stop hook / codex queue /
   mailbox / next prompt       │           next prompt
                           web UI + SSE
```

## What it does

* **Observes** both tools through their native hook systems (`SessionStart`, `UserPromptSubmit`,
  `PostToolUse`, `Stop`, `SessionEnd`, …). Every user prompt and every turn-final assistant
  message is recorded with metadata: project (git top-level), branch, cwd, model, permission
  mode, turn and tool-call counts, the transcript path.
* **Knows whether a session is working**: `working` (between prompt and Stop), `idle`,
  `waiting` (its Stop hook is being held for a partner), `ended`, plus a *needs you* flag when
  the tool raised a permission prompt. Claude Code's own live-session registry is read too, so
  desktop sessions started before the hooks existed still appear with name and busy/idle state.
* **Runs predefined multi-agent flows** (runbooks in `flows/*.json`, user flows in
  `~/.agenthub/flows/`): steps bound to roles, prompts as templates, **checks** after each step
  (shell command such as the test suite, regex on the message, an LLM judgement, git-clean) and
  **routing** by speaker, verdict regex, check results, an LLM router, or a default — with bounded
  loops. Built in: `implement-review` (implementer / reviewer until `APPROVED`, optional
  `gh pr review`), `plan-implement-review`, `ping-pong` (roles alternate every turn), `relay`,
  `review-only`. Roles can be swapped mid-run; a run can be advanced to any step by hand.
* **Thinks with an LLM** (pi-ai, `@earendil-works/pi-ai`): after every turn a cheap model
  (`openai-codex/gpt-5.6-luna` through your ChatGPT plan by default, or an AI gateway model via
  `AGENTHUB_MODEL`) writes a gist/state for the turn, keeps a rolling summary per session, refreshes
  a cross-session digest ("what is everyone doing, who needs me"), judges `llm` checks, routes
  `llm` routes, and answers questions about the current state.
* **Knows git**: repos and worktrees (which agent works in which worktree), dirty/ahead/behind,
  recent commits, open PR via `gh`; creates/removes worktrees and spawns agents into them.
* **Alerts**: permission prompts, failed checks, sessions that look blocked, runs that end.
* **Delivers** a message into a session through the best available path, in this order:
  1. *held Stop hook* — only when a run was started with *hold*: the session's Stop hook is kept
     open and answered with `{"decision":"block","reason":<message>}`, which both tools treat as
     the next instruction;
  2. *mailbox* — an idle Claude session is woken by its background `asyncRewake` hook;
  3. *codex queue* — `codex queue --thread <id> --message …` for an idle Codex session;
  4. *outbox* — injected as `additionalContext` at the session's next prompt (or as a `block` at
     its next Stop if it is working right now). When a run message ends up here the hub raises an
     alert, because the flow is now waiting for a human to type.
  By default runs do **not** hold: sessions go idle between turns (you can keep typing in them)
  and show as *waiting for partner* in the UI while their run expects the other session.
* **Mute** a session (conversation header or `POST /api/sessions/:id/mute`): its turn-final
  messages are not relayed into flows and hub deliveries wait in its outbox; unmuting flushes
  them through the mailbox or Codex queue.
* **Spawns** new sessions on request (`codex exec --json`, `claude -p`, `claude --bg`).

Nothing here uses undocumented APIs. Everything goes through hooks, public CLI commands and git.

## Install

```bash
cd agenthub
npm install
npm start                        # UI at http://127.0.0.1:4777; loads .env when present
```

Then install the hooks. User-level (all projects):

```bash
node install.mjs                 # writes ~/.claude/settings.json and ~/.codex/hooks.json (backups kept)
```

or project-local (only sessions started in that folder):

```bash
node install.mjs --project /path/to/repo
```

The installer copies `hooks/hook-client.mjs` and `hooks/mailbox.mjs` to `~/.agenthub/hooks/`
and points the hook commands there, so the global config never depends on where this checkout
lives. `node install.mjs --uninstall` removes exactly the entries it added.

* **Claude Code**: new sessions pick the hooks up immediately (desktop app and terminal alike).
* **Codex CLI**: the next interactive start shows *"Hooks need review"* once — choose *Trust all and
  continue*. Non-interactive runs use `codex exec --dangerously-bypass-hook-trust …`.
* **ChatGPT desktop app** (the successor of the discontinued standalone Codex app; it runs the same
  Codex core for its local threads): after an install it shows a *"Review hooks"* dialog listing
  the six agenthub hooks — choose *Allow all*; threads started after that report from their first
  turn. Threads that run in the cloud never run local hooks and stay invisible to the hub. The app
  also runs short helper threads ("suggest a next message"); the hub marks them as helpers and
  keeps them out of the session lists.
* **Codex threads without hooks** are still discovered: the hub scans `~/.codex` (rollouts and the
  thread index) for threads active in the last `AGENTHUB_CODEX_DISCOVER_DAYS` days (3) and lists
  them like Claude's registry sessions — name, folder, origin (ChatGPT app, TUI, `codex exec`),
  idle while recently active, ended otherwise, transcript readable. They become live the moment one
  of their hooks fires. A message sent to one goes into Codex's own per-thread queue, which a running
  process (ChatGPT app, TUI) takes at once and a dormant thread takes when it runs again.
* **Sub-agent threads are hidden.** Codex records a `subagent` source (and the parent thread) in the
  header of every thread it starts for itself — Guardian auto-reviews, spawned sub-threads,
  compaction — and the ChatGPT app's "suggest a next message" forks announce themselves in their
  prompt. The hub marks all of these as helpers: they never appear in the session lists or the
  event stream, only under their own `/api/sessions/:id`.
* **Is a hook even firing?** `touch ~/.agenthub/hooks.debug` and every hook invocation appends a
  line to `~/.agenthub/hooks.log` (event, session, hub answer); remove the file to stop.
* If the hub is not running, the hooks exit silently and nothing changes for the agents.
* Hooks installed both user-level and project-level fire twice; the hub ignores the duplicate.

## Using it

1. Start a Codex session and a Claude session (any way you like: the Claude desktop app, `claude`,
   `codex`, or a local thread in the ChatGPT app).
   Both appear in the UI with status.
2. In **Flows**, pick a flow (e.g. *Implement → review loop*), bind each role to a live session,
   fill the parameters (task, test command, max rounds) and start the run.
3. When the implementer ends its turn, the hub runs the checks, then the reviewer receives the
   review request (it arrives in the reviewer's terminal as a `[agent-hub] …` instruction). The
   implementer shows *waiting for partner* until the review is back. Fixes and re-reviews loop
   automatically; the run view shows the pipeline, round, checks and routing decisions; *swap
   roles*, *advance*, *stop* act immediately.
4. Any session can be messaged by hand from **Conversations** ("Send to…"), and the Overview digest
   tells you what every session is doing and who needs you.

## Configuration

The old `AGENT_HUB_*` spellings are still honoured; the first start after the rename moves
`~/.agenthub` to `~/.agenthub` and leaves a symlink behind.

| Env var | Default | Meaning |
| --- | --- | --- |
| `AGENTHUB_PORT` | `4777` | HTTP port (loopback only) |
| `AGENTHUB_HOME` | `~/.agenthub` | state file, hook scripts, spawned-session logs, user flows |
| `AGENTHUB_TOKEN` | *(none)* | if set, hooks/UI must send `Authorization: Bearer` (`AGENTHUB_TOKEN` env for the hooks, `?token=` for the UI) |
| `AGENTHUB_HOLD_SECONDS` | `3300` | max time a held Stop hook is kept open (hook `timeout` is 3600) |
| `AGENTHUB_HOLD_ALERT_MINUTES` | `20` | alert when a run has waited this long for one session |
| `AGENTHUB_STALE_MINUTES` | `180` | Codex/simulated sessions with no events for this long are marked ended (never while in a run) |
| `AGENTHUB_CODEX_DISCOVER_DAYS` | `3` | Discover Codex threads active this many days back from `~/.codex` (`0` disables) |
| `AGENTHUB_URL` | `http://127.0.0.1:4777` | where the hook scripts post |
| `AGENTHUB_MODEL` | `openai-codex/gpt-5.6-luna,openai-codex/gpt-5.6-terra,…` | comma-separated candidates; first with credentials wins; unset providers disable LLM features |
| `AGENTHUB_AUTH_FILE` | `~/.pi-ai/auth.json` | pi-ai OAuth credentials (ChatGPT plan / Claude plan); API-key providers read `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, … |
| `AGENTHUB_GATEWAY_LOGIN` | `ai-gateway-login` | executable that prints a fresh AI gateway API key; called for each request |
| `AGENTHUB_GATEWAY_ANTHROPIC_BASE_URL` | *(none)* | Anthropic-compatible gateway base URL; registers `anthropic-gateway/claude-haiku-5-5` when pi-ai has that model |
| `AGENTHUB_GATEWAY_OPENAI_BASE_URL` | *(none)* | OpenAI Responses-compatible gateway base URL; registers `openai-gateway/gpt-6.1-sol` when pi-ai has that model |

To use the AI gateway, copy [.env.example](.env.example) to `.env` and set the two endpoint URLs.
The Anthropic URL can match Claude Code's `ANTHROPIC_BASE_URL`; the OpenAI URL can match jscout's
`llm.openai_base_url` or `JSCOUT_PI_AI_OPENAI_BASE_URL`. Use Claude Code's `apiKeyHelper` as
`AGENTHUB_GATEWAY_LOGIN`: it returns a fresh key on every call, so AgentHub does not need to
read or rewrite Codex's auth file. The model list tries Haiku 5.5 first and Sol 6.1 if Haiku
is absent from pi-ai or the Anthropic gateway URL is not configured. AgentHub sends `low` reasoning
for both. Run `npm run llm:smoke` to verify a real gateway completion.

## HTTP API

The full contract (objects, SSE events, every endpoint) is in [docs/api.md](docs/api.md). In short:
`/hook/{claude,codex}`, `/api/state`, `/api/sessions/:id` (+ `/transcript`, `/send`, `/release`,
`/summarize`), `/api/flows`, `/api/runs` (+ `/stop`, `/advance`, `/swap`, `/retry-checks`,
`/message`), `/api/repos` (+ `/worktrees`), `/api/spawn`, `/api/llm/ask`, `/api/digest/refresh`,
`/api/alerts/:id/ack`, `/mailbox/:id`, `/events`.

Session ids are `claude:<session_id>` and `codex:<thread_id>` — the ids the tools themselves use
(`claude --resume <id>`, `codex resume <id>`).

## Layout

```
server/hub.mjs        HTTP server, hook handling, delivery, holds, SSE, registry sync, repos, alerts
server/flows.mjs      runbook engine: steps, checks, routing, holds
server/brain.mjs      LLM evaluation, summaries, digest, llm checks/routing, ask
server/llm.mjs        pi-ai model registry (OAuth plan providers + API keys)
server/git.mjs        worktrees, status, PRs, create/remove worktree
server/adapters.mjs   git info per cwd, Claude registry, Codex names, codex queue, spawn
server/transcript.mjs on-disk transcript readers (Claude jsonl, Codex rollout)
server/store.mjs      JSON state file
flows/*.json          built-in flow definitions
hooks/hook-client.mjs the command hook both tools run (stdin → hub → stdout)
hooks/mailbox.mjs     Claude asyncRewake poller (wakes an idle session)
ui/index.html         the web UI
install.mjs           hook installer / uninstaller
test/sim-run.mjs      simulated two-session implement→review run against a running hub
test/sim-main-vs-codex.mjs  simulated implementer paired with a REAL Codex reviewer (see docs/findings.md)
test/llm-smoke.mjs    one LLM call through pi-ai; test/llm-probe-models.mjs lists which plan models answer
docs/findings.md      what was researched, what works, what does not
```

## Tests

```bash
npm test                                   # backend + UI: isolated hubs exercised through the hook endpoints
                                           # (lifecycle, every delivery path, holds, flows, repos, transcripts,
                                           # registry, SSE, auth, restart, migration, mute, dedup, hook client,
                                           # mailbox poller, installer) and Chromium-driven UI checks on the mock
npm run test:backend                       # without the browser
npm run test:ui                            # browser only (needs playwright-core's cached Chromium; skipped otherwise)
node server/hub.mjs &                      # then, against a running hub:
SIM_CWD=/path/to/a/git/repo node test/sim-run.mjs      # simulated implement→review run (real shell check)
SIM_CWD=/path/to/a/git/repo node test/sim-smart.mjs    # LLM check + LLM routing (needs the LLM enabled)
SIM_CWD=/path/to/a/git/repo node test/sim-pingpong.mjs # ping-pong flow
```
