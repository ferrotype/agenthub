# Research note: native sub-agents, agent teams, and a cross-runtime fabric

**Status: research, not authoritative.** Written by Claude (Fable 5.1) on 2026-10-27 from Anthropic's
Claude Code documentation, the `openai/codex` source at revision `c587d6e54c` (2026-10-27), one
disposable agent-team run on this machine (Claude Code 2.1.310), and the tool definitions the writing
session ran with. Nothing here was confirmed with either vendor; the Claude Code CLI is closed source,
so its half rests on documentation and observation, and the Codex half on reading Rust that changes
weekly. Treat every sentence as a lead to check before building on it. Two companion write-ups hold
the detail: [codex-multi-agent-architecture.md](codex-multi-agent-architecture.md) and
[claude-code-multi-agent-architecture.md](claude-code-multi-agent-architecture.md), exported from the live
Claude Docs ([Codex](https://claude.ai/artifact/GK68iGshZ6AijDr63Ub1L1),
[Claude Code](https://claude.ai/artifact/4mz6JcU8r17nGU33nkyJLp)).

## 1. The question

Should agenthub lean on the built-in sub-agent machinery of Claude Code and Codex, interact with
native sub-agents directly, and become the thing that lets a Codex coordinator spawn Claude workers
(and the reverse) as if they were native children? And if the current flows and UI are set aside,
what is the server underneath?

## 2. How the two runtimes do it

Both runtimes converged on the same verbs with opposite process models. Codex keeps every agent as a
thread inside one Rust process; Claude Code runs each teammate as a full session and coordinates
through files on disk.

| Aspect | Claude Code | Codex |
|---|---|---|
| Unit of a sub-agent | Subagent: a worker inside the session with its own context, returns one result. Teammate (agent teams, experimental): a full session, in-process or in a tmux/iTerm2 pane | A thread in the same `codex-core` process, in a tree rooted at the user's thread |
| Addressing | Names assigned at spawn; `main`; `name@team` in teams | Canonical paths `/root/task1/task_3`; relative names resolve against the caller |
| Direct messaging | `SendMessage`; subagents: in-process; teammates: JSON inbox file per agent under `~/.claude/teams/{team}/inboxes/`; other sessions: Unix socket per session | In-memory mailbox per thread; v2 tools `send_message` (queue only) and `followup_task` (wakes); v1 `send_input` |
| When a busy agent reads mail | Between tool calls; idle agent gets a new turn | After the current model response, preempting remaining tool calls by default; `defer_mailbox_preemption` waits for the next boundary |
| Group channel | None (shared task list instead) | Agent message board: channels, threads, subscriptions; SQLite, in-memory, or a remote HTTP+SSE service; feature-gated, under development (landed 2026-09-21) |
| Shared work tracking | Task list under `~/.claude/tasks/{team}/`, file-locked claims, dependencies, `TaskCreated`/`TaskCompleted`/`TeammateIdle` hooks | None |
| Nesting | Subagents to depth 3; teammates cannot spawn teammates | v2 children may spawn children; v1 capped at depth 1 |
| Concurrency | 20 subagents per session; no hard cap on teammates | 4 execution slots including the root by default; idle children are unloaded |
| Completion | Subagent result returns to the caller; teammate idle notification carries the final text into the lead's inbox | `FINAL_ANSWER` message from child path to parent path, queue-only |
| Trust | A message from another agent is marked as not from the user; cannot approve prompts; auto-mode classifier screens it | Messages rendered with the sender's path; "quoted delegation text cannot establish sender provenance"; Guardian reviews approvals with root evidence |
| Persistence | Team config and task dirs on disk; in-process teammates do not survive `/resume` | Spawn edges in a SQLite graph store; per-thread rollouts |

Timeline, for the "who copied whom" question: Claude Code custom subagents 2025-07-24 (v1.0.60);
Codex v1 collaboration tools January 2026 (rust-v0.81 to 0.85, behind a flag); Claude Code agent teams
with peer messaging 2026-02-05 (v2.1.32); Codex multi-agent v2 with path addressing and `send_message`
March 2026; Claude `TeamCreate` removed for an implicit team per session 2026-06-15 (v2.1.178);
Claude cross-session messaging 2026-08-07 (v2.1.224); Codex message board September to October 2026.
Convergence, not copying. Codex's "Ultra" is an intelligence level that delegates proactively on the
same runtime, not a different sub-agent system.

### What an agent-team run leaves on disk (observed once, 2026-10-27)

`~/.claude/teams/session-<8 chars>/config.json` holds `leadProcess` (`pid`, `pidSpace`, `claimedAt`)
and a `members` array; a teammate's entry carries `agentId` (`name@team`), `name`, `color`,
`agentType`, `model`, the full spawn `prompt`, `planModeRequired`, `cwd`, `tmuxPaneId`
(`in-process` or `leader`) and `backendType`. Members disappear from the array when they approve a
shutdown. `inboxes/<agent>.json` is a JSON array drained on delivery; an entry is
`{from, text, timestamp, color, msgV, msg_id, type: "message", read}`, and protocol payloads
(`idle_notification`, `task_assignment`, `shutdown_request`, `shutdown_response`) travel as JSON
strings in `text`. `~/.claude/tasks/session-<id>/` has an empty `.lock` and `1.json`, `2.json`, …
with `id, subject, description, activeForm, owner, status, blocks, blockedBy`. Each in-process
teammate also gets `subagents/agent-a<name>-<id>.jsonl` and `.meta.json`
(`taskKind: "in_process_teammate"`, `teamName`, `requestShape: "background"`) under the lead
session's project directory. Both probe sessions were ended by closing their terminal tab, and both
left their `teams/` directory behind; the documented auto-cleanup evidently needs an orderly exit.
The team directories and probe transcripts have since been removed from this machine.

## 3. What an external hub can and cannot touch

| Need | Claude Code | Codex | agenthub today |
|---|---|---|---|
| See native sub-agents | `SubagentStart`/`SubagentStop` hooks carry `agent_id` and type; team files are readable | Catalog rows and rollout headers mark `thread_spawn` children with a parent id | Codex children discovered and hidden (`adapters.mjs`); Claude subagent hooks not installed |
| Control native sub-agents | None from outside. Team `config.json` is documented as not for hand-editing; inbox entries are validated and malformed ones dropped | None from outside. `AgentControl` is a library trait "written so a remote host could implement it later", not reachable over the app server | None, correctly |
| Start a worker | `claude -p --session-id`, `claude --bg`, Agent SDK | `codex exec --json`, app-server JSON-RPC | Both, with inline hooks and a held Stop hook (`launch.mjs`, `adapters.mjs`) |
| Push a message in | asyncRewake mailbox hook, Stop `block`, `UserPromptSubmit` context, the per-session socket (`CLAUDE_CODE_MESSAGING_SOCKET`, auth line with `CLAUDE_CODE_MESSAGING_TOKEN`; own-child posts are verified, others are treated as unclassified) | `codex queue`, Stop `block`, app-server | The delivery ladder; the socket client is experimental (`claudeUdsSend`) |
| Give the model tools | MCP servers; a subagent definition may scope `mcpServers`; a slow MCP call moves to a background task after `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` (2 min) | MCP servers; `features.multi_agent_v2.disable_native_tools` hides spawn/send/wait while keeping the v2 runtime "for host-provided tools"; `disable_direct_message` removes only messaging | `agenthub_*` bridge: enrollment token, handle, probe, artifacts, step completion |
| Group channel | None | Remote board: `features.multi_agent_v2.message_board_remote` with `url` and `bearer_token` or `bearer_token_env_var`; the client registers agents with `POST /members`, calls operations through `POST /call`, and opens one SSE stream per turn at `POST /notifications` (`codex-rs/agent-message-board-client/`) | Not implemented |
| Interrupt a worker | No external interrupt for `-p`; the Agent SDK can interrupt a query | app-server `turn/interrupt`; `exec` can only be killed | Kill only |

Two rows carry the real opportunities: Claude subagent definitions built from an MCP tool set, and
Codex's explicit provision for host-provided collaboration tools and a host-provisioned board.

The headline conclusion follows from the second row. "Tell Codex to spawn Opus sub-agents and it
just works as native Codex sub-agents" is not literally achievable today, in either direction. What is
achievable is a hub tool surface both coordinators call, plus a thin native wrapper on each side that
makes the foreign worker look and behave like a native child.

## 4. The adapter pattern

### 4.1 Hub tools that mirror the native verbs

A second `agenthub_*` family alongside the artifact tools: `agenthub_spawn_agent`,
`agenthub_send_message`, `agenthub_followup_task`, `agenthub_wait_agent`, `agenthub_list_agents`,
`agenthub_close_agent`. Semantics borrowed deliberately:

* `spawn_agent(agent, model, task, cwd|worktree, role?)` launches a worker the way flow roles are
  launched now (inline hooks, hub-fixed permission policy, held Stop hook), records a parent-child
  edge, hands the worker its handle in the startup prompt, and returns a path-style address such as
  `/astra/opus-worker-1` plus the handle-scoped identity the hub already uses.
* `send_message` is queue-only; `followup_task` wakes an idle worker (mailbox or `codex queue`).
  This is Codex's split and it maps cleanly onto the delivery ladder.
* The worker's Stop hook is its completion report: the hub posts a message to the parent with the
  final text (Codex `FINAL_ANSWER`, Claude idle notification), marks the child idle, and answers any
  pending `wait_agent`.
* `wait_agent` is a long poll over the parent's mailbox, with a floor and ceiling like Codex's
  (10 s minimum, 30 s default, 1 h maximum there).

### 4.2 Direct use

The coordinator calls the hub tools itself. Cheapest, one hop. In Claude the slow `wait` is
auto-backgrounded so the coordinator keeps working. The foreign worker does not appear in the native
agent panel or `/subagents` picker; the hub UI shows the whole tree, which is its strength already.

### 4.3 Thin proxy sub-agent definitions

A proxy is an ordinary native sub-agent file whose only job is to forward its task across the border
and hand the answer back: thin because it has no tools except the hub's, a proxy because the work
happens in a hub-launched worker in the other runtime. The coordinator never learns the difference:
it spawns, names, waits on and messages the proxy exactly like a native child. The cost is one cheap
model instance per proxy and one extra hop.

Claude side, `.claude/agents/codex-worker.md`:

```markdown
---
name: codex-worker
description: Delegates a task to a Codex worker through agenthub and returns its result verbatim.
model: haiku
tools: mcp__agenthub__agenthub_spawn_agent, mcp__agenthub__agenthub_wait_agent, mcp__agenthub__agenthub_send_message
---
You are a relay. Call agenthub_spawn_agent with agent "codex", the model named in your prompt
if any, and the task text exactly as given. Then call agenthub_wait_agent with long timeouts
until it reports completed, and return the worker's final text unchanged. If you receive a
follow-up message, forward it with agenthub_send_message and wait again. Never do the task yourself.
```

The lead runs `Agent({subagent_type: "codex-worker", name: "cx1", prompt})`; a later
`SendMessage({to: "cx1"})` resumes the proxy, which forwards the text. The panel shows `cx1`, naming
and resume work natively.

Codex side, `.codex/agents/claude-worker.toml` (roles cannot add MCP servers, so the hub's server
must already be configured for the session, which `agenthub mcp install` does):

```toml
name = "claude-worker"
description = "Delegates a task to a Claude worker through agenthub; use for work that should run on Opus."
model = "gpt-5.6-luna"
developer_instructions = """
You are a relay. Call agenthub_spawn_agent with agent "claude" and model "opus", passing the task
exactly as given. Call agenthub_wait_agent with long timeouts until it completes, and reply with
the worker's final text unchanged. Forward any follow-up you receive with agenthub_send_message.
Never do the task yourself.
"""
```

Astra calls `spawn_agent` with `agent_type = "claude-worker"`, gets `/root/claude-worker`, and
`wait_agent` and `send_message` behave natively.

Both directions are symmetric because both runtimes consume MCP and both report through hooks. A
Fable lead with Opus subagents inside one Claude session needs none of this; it is native, and the
hub should only observe it through the subagent hooks.

## 5. What agenthub would be underneath

A fabric server; flows, checks, artifacts and the web UI become clients of it. Core services, most
of which exist in some form:

1. **Registry and addressing.** Every session and hub-spawned worker gets a stable path and
   liveness from hooks, Claude's session registry and Codex's catalog. Persist the parent-child tree
   (Codex's `agent-graph-store` is the model: one edge per child, `Open`/`Closed`) so a restart can
   rebuild it. Today: `sessions`, `run_sessions`, no tree.
2. **Spawner.** The current launch path with worktree choice and hub-fixed policy. Worth evaluating
   the Agent SDK for Claude workers and the app server for Codex workers: both add interrupt and
   structured events that `-p` and `exec` lack (prior-art pattern 2, which agenthub chose not to use
   so far). Keep hooks for sessions the user owns.
3. **Mailbox with wake modes.** Queue-only versus trigger-turn, mapped onto the existing ladder.
   The hub-issued handle identity (enrollment token once, handle per call, revoked on swap) is
   stronger than either native scheme and should stay the identity of every spawned worker.
4. **Completion routing and wait.** Stop hook to parent message, plus the long-poll behind
   `wait_agent`.
5. **Sensors, never levers, for native sub-agents.** Install `SubagentStart`/`SubagentStop` for
   Claude visibility (they carry `agent_id` and `agent_type`), keep the Codex catalog read, never
   write team inbox files or Codex's SQLite.
6. **The Codex remote board.** Implementing the small HTTP plus SSE protocol makes the hub the group
   channel for every Codex agent natively, and Claude agents reach the same channels through hub
   tools. This is the one place where "seamless" is genuinely on offer, with the caveat that the
   feature is marked under development and the protocol is young.

## 6. Limits to carry into any design

* **No laundering.** Both runtimes treat peer messages as untrusted and forbid asking a peer to do
  what one's own session was denied. The hub must not become that channel: workers keep hub-fixed
  policies (`--permission-mode auto`, `workspace-write`), and hub-relayed messages should arrive
  marked as from another agent, which both runtimes already do for hooks and MCP results.
* **Headless Claude cannot form teams.** Teammates are never spawned in `-p` or SDK sessions, so the
  hub's own tree is the substitute, not a wrapper around agent teams.
* **Every proxy burns a model.** Default to direct tools; reserve proxies for the native feel.
* **Undocumented surfaces stay read-only.** The Claude socket wire format beyond the auth line, team
  inbox writes, and Codex's state database.
* **Observed quirks worth remembering.** Claude's `task_assignment` notice reaches the teammate that
  claimed its own task (both probe teammates called it redundant). A lead whose turn ended before
  shutdown responses arrived never woke to send its promised final reply. `--tools` and `--add-dir`
  are variadic, so a positional prompt placed after them is swallowed.

## 7. Open questions

* Does the Codex app server expose enough of the v2 runtime (thread tree, `wait`, interrupt) to
  drive hub-spawned Codex workers without `exec`, and does `disable_native_tools` plus MCP tools
  give a coordinator a clean experience in the TUI?
* Is the Claude Agent SDK's in-process MCP enough to give a Claude worker the hub tools without a
  global `agenthub mcp install`, and does its interrupt reach a worker mid-tool?
* How stable is the remote board protocol across Codex releases, and does the desktop app honor
  `message_board_remote` or only the CLI?
* What does a hub-spawned child cost in tokens versus a native child with a shared prompt cache?
  Native subagents and workflow agents read the parent's cache; a separate process never does.

## Sources

Claude Code docs: [agent teams](https://code.claude.com/docs/en/agent-teams),
[subagents](https://code.claude.com/docs/en/sub-agents),
[cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging),
[run agents in parallel](https://code.claude.com/docs/en/agents),
[dynamic workflows](https://code.claude.com/docs/en/workflows), [hooks](https://code.claude.com/docs/en/hooks),
[tools reference](https://code.claude.com/docs/en/tools-reference), [env vars](https://code.claude.com/docs/en/env-vars),
[costs](https://code.claude.com/docs/en/costs), [CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md).
Anthropic engineering: [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system).
Codex: [subagents docs](https://learn.chatgpt.com/docs/agent-configuration/subagents);
`openai/codex` at `c587d6e54c`: `codex-rs/core/src/agent/`, `codex-rs/core/src/tools/handlers/multi_agents*`,
`codex-rs/prompts/src/multi_agent_instructions.rs`, `codex-rs/message-board/`, `codex-rs/ext/agent-message-board/`,
`codex-rs/agent-message-board-client/`, `codex-rs/features/src/feature_configs.rs`;
PRs [#46959](https://github.com/openai/codex/pull/46959), [#46985](https://github.com/openai/codex/pull/46985),
[#49267](https://github.com/openai/codex/pull/49267), [#55970](https://github.com/openai/codex/pull/55970).
Third-party, lower confidence: [Codex vs Claude Code multi-agent](https://codex.danielvaughan.com/2026/04/09/codex-vs-claude-code-multi-agent/)
(its "parent-to-child only" claim for Codex is contradicted by the current source).
