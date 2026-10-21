# Prior art: hubs that orchestrate or observe Claude Code / Codex sessions

Facts collected 2026-10-22 (stars and release dates from the GitHub API that day). CC = Claude
Code, Cx = Codex, WT = git worktree per session. "—" = not documented.

| Name | Integration | Status view | Message relay | Flows | LLM summarize/route | Notes / URL |
|---|---|---|---|---|---|---|
| **Claude Squad** (terminal TUI) | tmux session + WT per agent | Running/Ready/Paused from hashing `tmux capture-pane` output | — | — | — | CC, Cx, Gemini, Aider; AGPL-3.0; 8.6k★; v1.0.20 (2026-08-20). https://github.com/smtg-ai/claude-squad |
| **Vibe Kanban** (kanban, agent per task) | WT; CC via `claude -p` stream-json + `--permission-prompt-tool=stdio`; Cx via app-server JSON-RPC; ACP for others; ships an MCP server | task-board state | — | Cx review executor | AI PR descriptions | Apache-2.0; 28.4k★; company shut down 2026-04-10, community-maintained. https://github.com/BloopAI/vibe-kanban |
| **Conductor** (Mac app) | bundled CC + Cx binaries, WT; REST `/v0` (send prompt, read transcript, cancel, webhook "routines") | `GET /v0/sessions/{id}/status`: idle/working/errored | agents brief/steer other sessions via the API | Plan mode; Review action; implementer + reviewer on one diff | AI titles, PR drafts | Free / Pro $50 / Teams $60. https://www.conductor.build/llms-full.txt |
| **Superset** (agent terminal IDE) | Electron/node-pty; writes notify hooks into `~/.claude/settings.json` and `~/.codex/hooks.json`; speaks Cx app-server | working/done, chimes, dock badges | — | presets, automations | — | Elastic-2.0; 15.4k★; v1.39.0 (2026-10-19). https://github.com/superset-sh/superset |
| **Nimbalyst** (ex-Crystal) | Electron, WT; Claude Agent SDK + Cx app-server | session board; mobile "who needs you" | — | — | AI-drafted commits | MIT; 2.0k★; v0.81.7. https://github.com/Nimbalyst/nimbalyst |
| **Symphony** (OpenAI) | polls Linear/GitHub Issues/Jira; `codex app-server` per issue workspace; `WORKFLOW.md` | Phoenix LiveView dashboard + JSON API; 300 s stall timeout | — | tracker states as handoffs | — | Apache-2.0; 27.8k★; v0.0.3. https://github.com/openai/symphony |
| **Paperclip** ("company" of agents) | heartbeat wakeups; adapters for CC CLI (resume), `codex exec`, Cx app-server, HTTP | dashboard, run history | tickets/task threads along an org chart | team templates, routines, budgets | — | MIT; 105.6k★. https://github.com/paperclipai/paperclip |
| **Gas Town** (Yegge) | `gt` CLI over tmux; CC hooks; Beads git-backed issues | `gt dashboard`; `gt feed` flags stuck agents | `gt mail`, `gt nudge` | Mayor/Polecat/Witness/Refinery roles; TOML formulas; merge queue | Mayor agent dispatches | MIT; 18.5k★; v1.2.1. https://github.com/gastownhall/gastown |
| **ccswarm** | Rust CLI; CC + `codex exec`; WT; optional A2A | `ccswarm tail`, cost/diff | — | `review-fix`, `team`, `research` | per-stage provider | MIT; 153★; v0.10.2. https://github.com/nwiizo/ccswarm |
| **Ruflo** (ex-claude-flow) | MCP server + CC hooks | console/TUI: agents, tokens, cost | cross-machine "federation" | workflow templates | "smart routing" across providers | MIT; 78.2k★; v3.59.12; a third-party review says the hive-mind transport is stubbed. https://github.com/ruvnet/ruflo |
| **MCP Agent Mail** | HTTP MCP server: identities, inboxes, threads (git + SQLite), file leases | `/mail` web UI | agent-to-agent mail, human overseer | — | `summarize_thread` (optional LLM) | Rust port v0.3.39. https://github.com/Dicklesworthstone/mcp_agent_mail |
| **ntm** (tmux control plane) | tmux panes; `--robot-*` JSON; REST/SSE/WS | pane parsing + readiness regexes | `ntm send --all`; Agent Mail | pipeline, ping-pong, review-gate | — | 460★; v1.37.2. https://github.com/Dicklesworthstone/ntm |
| **Agent Deck** (TUI + web) | tmux polling; Cx `notify` hook | Running/Waiting/Idle/Error | `session send`; parent nudged on child state change | "Conductor" sessions supervise others; Telegram/Slack bridges | conductor is an agent | MIT; 1.1k★; v1.16.30. https://github.com/asheshgoplani/agent-deck |
| **ccmanager** | own PTY, WT | Busy/Waiting/Idle; command hook on status change | — | — | — | MIT; 1.3k★; v4.4.9. https://github.com/kbwo/ccmanager |
| **Maestro** (desktop fleet app) | pass-through to agent CLIs | queues messages until agent ready | "Group Chat": moderator agent routes questions | Auto Run markdown playbooks | moderator routes | AGPL-3.0; 3.5k★; v1.0.2. https://github.com/RunMaestro/Maestro |
| **Agor** (multiplayer canvas) | Claude Agent SDK; Cx app-server; WT | live session follow; cost | — | fork/spawn session trees; "zones" fire templated prompts | — | BUSL-1.1; 1.5k★. https://github.com/preset-io/agor |
| **Agent Orchestrator** (ex-Composio) | local daemon watches agents + SCM; WT | Working / Needs you / In review / Ready to merge | CI failures and review comments routed to the owning worker | orchestrator agent plans, delegates | orchestrator agent | Apache-2.0; 13.5k★; v0.14.4. https://github.com/OrchestratorInc/agent-orchestrator |
| **Happy** (mobile/web client) | `happy` wrapper; CC via PTY or Agent SDK; Cx via app-server stdio; E2E relay | mobile/web | — | — | — | MIT; 24.3k★. https://github.com/slopus/happy |
| **Omnara** | `omnarad` daemon + managed-agent platform | dashboard; approvals | — | — | — | Apache-2.0; 3.0k★. https://github.com/omnara-ai/omnara |
| **nestbox** | Telegram forum topics = CC agents via Agent SDK | typing… | orchestrator `delegate` tool | orchestrator + branches | nightly journal summary | MIT. https://github.com/shinzo13/nestbox |
| **Ralph loops** | `while :; do cat PROMPT.md \| claude ; done`; Anthropic plugin re-feeds the prompt via a Stop hook | — | — | `--max-iterations`, `--completion-promise` | — | https://ghuntley.com/ralph/ ; https://github.com/anthropics/claude-code/tree/main/plugins/ralph-wiggum |
| **codex-plugin-cc** (OpenAI) | CC plugin wrapping the local Cx app server | `/codex:status`, `/codex:result` | `/codex:rescue`, `/codex:transfer` | `/codex:review`, `/codex:adversarial-review`; opt-in Stop-hook gate | Cx reviews | Apache-2.0; 34.4k★; v1.0.6. https://github.com/openai/codex-plugin-cc |
| **GitHub Agent HQ** | hosted sessions from issues/PRs/@mentions | progress + session logs | — | several agents on one task | — | Claude/Codex preview 2026-02-04. https://github.blog/news-insights/company-news/pick-your-agent-use-claude-and-codex-on-agent-hq/ |
| Also | cmux (Ghostty terminal, OSC 9/99/777 + `cmux notify`, 28.3k★); emdash (installs lifecycle hooks, 6.0k★); Coder AgentAPI (archived) | | | | | https://github.com/manaflow-ai/cmux ; https://github.com/generalaction/emdash ; https://github.com/coder/agentapi |

## Official multi-agent features

**Claude Code agent teams** (experimental, `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`): a lead spawns
teammates (separate CC instances) sharing a task list and messaging via `SendMessage`; mailboxes are
JSON files under `~/.claude/teams/{team}/inboxes/`; hooks `TeammateIdle`, `TaskCreated`,
`TaskCompleted`; one team per session, no `-p`. Agent view: `claude agents`, `claude --bg`,
`claude agents --json`. Cross-session messaging (v2.1.224+): `ListAgents`/`SendMessage` over a
per-session Unix socket. Channels: MCP servers declaring `claude/channel` push events into a session.

**Codex**: subagents on by default (`[agents]`, `.codex/agents/*.toml`, `/subagents`); feature
flags `multi_agent` (spawn/send_input/wait/close/resume), `multi_agent_v2` (path-addressed agents),
`agent_message_board` (SQLite board, in development). `codex agents` dashboard and `codex queue`
arrived in v0.149 (2026-08-20); the app-server daemon auto-starts since v0.157 (2026-09-25).
`codex mcp-server` was removed.

## Claude ↔ Codex cross-review, as others do it

* codex-plugin-cc (`/codex:review`, read-only; optional Stop-hook gate; README warns about long loops).
* yanchuk/claude-plugin-codex: the reverse direction (`$claude review` from Codex).
* hamelsmu/claude-review-loop (723★): Codex writes `reviews/review-<id>.md`, Claude fixes what it agrees with.
* promptadvisers/claudex (rotating reviewer personas, 3 rounds), novacon/check-loop (app-server, 6 rounds), andreidavid/codex-review (PostToolUse hook on `git commit` → `codex exec review --json`), cathrynlavery/codex-skill (plan review).
* Write-ups converge on: the first reviewer should be the model that did not write the change; keep the reviewer read-only; cap the rounds.

## Patterns seen (and where agent-hub sits)

1. Terminal control via tmux/PTY (Claude Squad, Gas Town, ntm, Agent Deck, ccmanager, Superset, Happy) vs **hook-reported status** (Superset, emdash, Agent Deck's Cx notify) — agent-hub uses hooks only, no terminal scraping.
2. Structured drivers: Cx app-server JSON-RPC, CC stream-json / Agent SDK — agent-hub uses `codex queue`/`codex exec` and `claude -p/--bg` and does not drive sessions through protocols.
3. Worktree per agent is near-universal — agent-hub reads worktrees and can create them and spawn into them.
4. Message relays: JSON mailboxes, Unix sockets, `codex queue`, MCP mail, CLI sends, REST — agent-hub's relay is the held Stop hook plus `codex queue`/mailbox/outbox.
5. Supervisor agents (Gas Town Mayor, Agent Deck conductors, Maestro moderator) — agent-hub's "brain" is a cheap model used for checks, routing, summaries and a digest, not an autonomous supervisor.
6. Stop-hook loops (Ralph, codex-plugin-cc gate, review-loop plugins) — agent-hub generalises these into flows with bounded loops and checks.
