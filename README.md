# agenthub

A small local server that lets **Claude Code** and **Codex CLI** sessions talk to each other,
shows every session (what it is doing, whether it is working) in a web UI, and runs
implementer / reviewer loops between two sessions across the two tools.

```
 Claude Code ──hooks──▶ ┌──────────────┐ ◀──hooks── Codex CLI
 (desktop app,          │   agent-hub  │            (TUI, codex exec)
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
  `~/.agent-hub/flows/`): steps bound to roles, prompts as templates, **checks** after each step
  (shell command such as the test suite, regex on the message, an LLM judgement, git-clean) and
  **routing** by speaker, verdict regex, check results, an LLM router, or a default — with bounded
  loops. Built in: `implement-review` (implementer / reviewer until `APPROVED`, optional
  `gh pr review`), `plan-implement-review`, `ping-pong` (roles alternate every turn), `relay`,
  `review-only`. Roles can be swapped mid-run; a run can be advanced to any step by hand.
* **Thinks with an LLM** (pi-ai, `@earendil-works/pi-ai`): after every turn a cheap model
  (`openai-codex/gpt-5.6-luna` through your ChatGPT plan by default, any provider via
  `AGENT_HUB_MODEL`) writes a gist/state for the turn, keeps a rolling summary per session, refreshes
  a cross-session digest ("what is everyone doing, who needs me"), judges `llm` checks, routes
  `llm` routes, and answers questions about the current state.
* **Knows git**: repos and worktrees (which agent works in which worktree), dirty/ahead/behind,
  recent commits, open PR via `gh`; creates/removes worktrees and spawns agents into them.
* **Alerts**: permission prompts, failed checks, sessions that look blocked, runs that end.
* **Delivers** a message into a session through the best available path, in this order:
  1. *held Stop hook* — the session's Stop hook is kept open; the hub answers it with
     `{"decision":"block","reason":<message>}`, which both tools treat as the next instruction;
  2. *mailbox* — an idle Claude session is woken by its background `asyncRewake` hook;
  3. *codex queue* — `codex queue --thread <id> --message …` for an idle Codex session;
  4. *outbox* — injected as `additionalContext` at the session's next prompt (or as a `block` at
     its next Stop if it is working right now).
* **Spawns** new sessions on request (`codex exec --json`, `claude -p`, `claude --bg`).

Nothing here uses undocumented APIs. Everything goes through hooks, public CLI commands and git.

## Install

```bash
cd agenthub
npm install                      # only needed for the optional channel server (MCP SDK)
node server/hub.mjs              # UI at http://127.0.0.1:4777
```

Then install the hooks. User-level (all projects):

```bash
node install.mjs                 # writes ~/.claude/settings.json and ~/.codex/hooks.json (backups kept)
```

or project-local (only sessions started in that folder):

```bash
node install.mjs --project /path/to/repo
```

The installer copies `hooks/hook-client.mjs` and `hooks/mailbox.mjs` to `~/.agent-hub/hooks/`
and points the hook commands there, so the global config never depends on where this checkout
lives. `node install.mjs --uninstall` removes exactly the entries it added.

* **Claude Code**: new sessions pick the hooks up immediately (desktop app and terminal alike).
* **Codex**: the next interactive start shows *"Hooks need review"* once — choose *Trust all and
  continue*. Non-interactive runs use `codex exec --dangerously-bypass-hook-trust …`.
* If the hub is not running, the hooks exit silently and nothing changes for the agents.

## Using it

1. Start a Codex session and a Claude session (any way you like: desktop app, `claude`, `codex`).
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

| Env var | Default | Meaning |
| --- | --- | --- |
| `AGENT_HUB_PORT` | `4777` | HTTP port (loopback only) |
| `AGENT_HUB_HOME` | `~/.agent-hub` | state file, hook scripts, spawned-session logs |
| `AGENT_HUB_TOKEN` | *(none)* | if set, hooks/UI must send `Authorization: Bearer` (`AGENT_HUB_TOKEN` env for the hooks, `?token=` for the UI) |
| `AGENT_HUB_HOLD_SECONDS` | `3300` | max time a paired session's Stop hook is held (hook `timeout` is 3600) |
| `AGENT_HUB_URL` | `http://127.0.0.1:4777` | where the hook scripts post |
| `AGENT_HUB_MODEL` | `openai-codex/gpt-5.6-luna,openai-codex/gpt-5.6-terra,…` | comma-separated candidates; first with credentials wins; unset providers disable LLM features |
| `AGENT_HUB_AUTH_FILE` | `~/.pi-ai/auth.json` | pi-ai OAuth credentials (ChatGPT plan / Claude plan); API-key providers read `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, … |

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
npm test                                   # 21 tests: boots isolated hubs, exercises hooks, delivery, holds,
                                           # flows, repos/worktrees, transcripts, registry, SSE, auth, restart,
                                           # the hook client, the mailbox poller and the installer
node server/hub.mjs &                      # then, against a running hub:
SIM_CWD=/path/to/a/git/repo node test/sim-run.mjs      # simulated implement→review run (real shell check)
SIM_CWD=/path/to/a/git/repo node test/sim-smart.mjs    # LLM check + LLM routing (needs the LLM enabled)
SIM_CWD=/path/to/a/git/repo node test/sim-pingpong.mjs # ping-pong flow
```
