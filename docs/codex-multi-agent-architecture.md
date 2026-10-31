# Codex Multi-Agent Architecture

**Status: research write-up, not authoritative.** Written by Claude (Fable 5.1) on 2026-10-27 from the `openai/codex` source at revision `c587d6e54c` (2026-10-27); nothing was confirmed with the vendor. Exported from the [live Claude Doc](https://claude.ai/artifact/GK68iGshZ6AijDr63Ub1L1), which may be newer; the figure was redrawn in Mermaid for this copy. Companion to [research-subagents-cross-runtime.md](research-subagents-cross-runtime.md).

## Scope and repository map

Codex runs sub-agents as extra threads inside one Rust process, addressed by path in a tree, with an in-memory mailbox for direct messages and a SQLite or remote message board for group discussion. This document explains that machinery as it stands in the `openai/codex` checkout at `~/git/codex`, revision `c587d6e54c` from 27 October 2026. The repository is the CLI: `codex-cli` is the thin npm launcher, and `codex-rs` is the Rust workspace that holds the core runtime, the terminal UI and the app server.

All multi-agent code lives in `codex-rs`. The table lists where each part sits, measured in lines of Rust without test files.

| Location in `codex-rs` | What it holds | Lines |
| --- | --- | --- |
| `core/src/agent/` | The agent tree runtime: registry, roles, child configuration, history forks, and the `control/` plane for spawn, delivery, waiting, interrupt and close | about 6,200 |
| `core/src/tools/handlers/multi_agents*` | The model-facing tools: `multi_agents/` is v1, `multi_agents_v2/` is v2, `multi_agents_spec.rs` holds both tool schemas and descriptions | about 3,400 |
| `core/src/session/multi_agents.rs`, `core/src/thread_manager.rs` | Session-side glue: how a thread becomes a parent, how children are started and resumed | mixed |
| `prompts/src/multi_agent_instructions.rs`, `core/src/context/multi_agent_mode_instructions.rs` | The developer-role instructions injected into a coordinator's context | about 200 |
| `protocol/src/agent_path.rs`, `protocol/src/protocol.rs` | `AgentPath`, `AgentStatus`, `SessionSource` and `SubAgentSource`, the wire types shared with the app server | mixed |
| `agent-roles/` | Discovery and loading of built-in and TOML-defined agent roles | 592 |
| `features/src/feature_configs.rs` | The `multi_agent` and `multi_agent_v2` feature flags and their sub-keys | mixed |
| `message-board/` | Shared board operations with local SQLite, in-memory and remote backends, plus the eleven board tools | 6,012 |
| `ext/agent-message-board/`, `agent-message-board-client/` | Board installation into a runtime, and the HTTP plus Server-Sent Events client for remote boards | 1,193 |

Read the sections in order for the full picture, or jump to the walkthrough for a concrete trace and to the file index for where to read next. Line counts and quotes come from the checkout itself; nothing here is taken from OpenAI's public documentation, which does not yet describe this layer.

## Runtime model: one process, a tree of threads

A Codex sub-agent is not a separate process. It is another thread in the same `codex-core` runtime, owned by the same thread manager as the user's conversation, and placed in a tree whose root is that conversation. Everything else in this document follows from that choice: addressing is by path in the tree, messages move through in-memory queues, and all agents share one working directory and sandbox.

```mermaid
flowchart TB
  subgraph P["codex-core process, one per Codex session"]
    direction LR
    R["Root thread /root<br/>the user conversation<br/>spawns, waits, integrates"]
    C["LocalAgentControl<br/>registry: paths, limits<br/>in-memory mailboxes<br/>4 execution slots<br/>routes completion reports<br/>unloads idle children"]
    W["Child /root/fix_tests<br/>worker role, forked history<br/>same cwd and sandbox"]
    E["Child /root/explore<br/>explorer role, fresh history<br/>may spawn its own children"]
    TM["ThreadManager<br/>owns every thread<br/>spawn edges and rollouts"]
    B["Message board adapter<br/>channels, threads, subscriptions, fanout<br/>notifies only agents with a running turn"]
    R -- "spawn_agent, send_message, wait_agent" --> C
    C -- "creates, delivers mail" --> W
    E -- "mail, completion reports" --> C
    C -- "new threads" --> TM
    R -- "post, read, subscribe" --> B
    E -- "post, read" --> B
  end
  S["SQLite state database<br/>agent graph: spawn edges Open or Closed<br/>board: channels, posts, subscriptions"]
  RB["Remote board service, optional<br/>POST /members, POST /call<br/>SSE /notifications per turn"]
  B -- "local backend" --> S
  B -- "remote backend" --> RB
```

*Every agent is a thread in one process, linked by mailboxes and a board.*

The root and its children are threads under one controller: tool calls become mailbox deliveries, the thread manager creates and resumes threads, and the board is the only shared store besides the working directory itself.

**Identity.** Every agent is a `ThreadId`. A spawned agent's thread carries `SessionSource::SubAgent(SubAgentSource::ThreadSpawn { parent_thread_id, depth, agent_path, agent_nickname, agent_role })` in `protocol/src/protocol.rs`, so the thread itself records who spawned it, how deep it sits, its canonical path, its display nickname and its role. Other sub-agent sources exist for review, compaction and memory consolidation; those are internal helpers, not collaborators.

**Addressing.** `AgentPath` in `protocol/src/agent_path.rs` is an absolute path string rooted at `/root`. `join` appends a validated name; `resolve` turns a reference into a path: the literal `/root` is the root, anything starting with `/` is taken as absolute, and a bare name is appended to the caller's own path. That is why a coordinator at `/root` can say `task_3` to mean `/root/task_3`, while an agent elsewhere in the tree must spell out `/root/task_3`. A second absolute root, `/morpheus`, is reserved in the path grammar for a non-tree participant; nothing under `core/` resolves to it.

**Registry.** `core/src/agent/registry.rs` holds one `AgentRegistry` per user session, shared by every agent in the tree. It maps paths to metadata and thread IDs to registered agents, reserves unique nicknames and paths at spawn time, and counts spawned threads against the session's limit. Its doc comment states the single limit it enforces: the total number of sub-agent threads per user session. Metadata is "shared by loaded and unloaded agents", so an agent keeps its identity after its runtime is unloaded.

**Status.** `AgentStatus` has seven states: `PendingInit`, `Running`, `Interrupted`, `Completed(Option<String>)` carrying the final assistant message, `Errored(String)`, `Shutdown` and `NotFound`. `core/src/agent/status.rs` derives the next status from each emitted event rather than storing it separately.

**Persistence.** The `agent-graph-store` crate is a "storage-neutral parent/child topology for thread-spawned agents". It stores one directional spawn edge per child with a status of `Open` or `Closed`, lists children and breadth-first descendants in stable order, and lets a restarted session rebuild the tree. `restore_v2_agent_metadata` in `control/spawn.rs` re-registers those identities without reopening any runtime.

**Residency.** Under v2, an idle child's runtime can be unloaded while its identity, history and queued mail survive. `control/residency.rs` "accounts for resident MAv2 children and unloads exact idle runtimes while preserving their state". A later message or `ensure_child_loaded` call reloads the child through its live parent, which validates ownership first.

**Control plane contract.** `core/src/agent/api.rs` defines the `AgentControl` trait as the one coordination interface, written so a remote host could implement it later: "Coordinates agent operations and shared state through a local or host backend." Its operations are resolve, spawn, send, take and watch mailbox, ensure child loaded, interrupt, list, child paths, admission and usage accounting, turn finished, config propagation and Guardian evidence. One sentence in its doc sets the delivery semantics for the whole system: "Successful delivery means accepted, not read by the model." The local implementation is `LocalAgentControl` in `core/src/agent/control.rs`, one handle per session, all sharing a `LocalAgentRuntime` that holds the registry, the mailboxes, the tree-wide routing tier and shutdown state.

## The model-facing tool surface: v1 and v2

Codex ships two generations of collaboration tools and picks one per turn. `MultiAgentVersion` is `Disabled`, `V1` or `V2`; `core/src/tools/spec_plan.rs` reads it from the turn context and registers the matching handlers. The `multi_agent` feature key is stable and on by default and gives v1. The `multi_agent_v2` key is stable but off by default and gives v2, which is also what newer models request through their model metadata. The two generations share no tool name except `spawn_agent`.

| Tool | Generation | What it does, in the tool's own description |
| --- | --- | --- |
| `spawn_agent` | v1 and v2 | "Spawn a sub-agent for a well-scoped task." In v2 the child gets a canonical path under the caller, "the same tools as you and the ability to spawn its own subagents", and "its final answer will be provided to you when it finishes." |
| `send_input` | v1 | "Send a message to an existing agent. Use interrupt=true to redirect work immediately." |
| `wait_agent` | v1 | "Wait for agents to reach a final status." Returns final statuses keyed by agent ID. |
| `resume_agent` | v1 | Reopens a closed or unloaded agent from its recorded rollout. |
| `close_agent` | v1 | "Close an agent and any open descendants when they are no longer needed." Completed agents still count toward the concurrency limit until closed. |
| `send_message` | v2 | "Send a message to an existing agent. The message will be delivered promptly. Does not trigger a new turn." |
| `followup_task` | v2 | "Send a follow-up task to an existing non-root target agent and trigger a turn if it is idle." |
| `wait_agent` | v2 | "Wait for a mailbox update from any live agent, including queued messages and final-status notifications." Returns a summary of which agents have updates, not their content. |
| `interrupt_agent` | v2 | "Interrupt an agent's current turn, if any, and return its previous status. The agent remains available for messages and follow-up tasks." |
| `list_agents` | v2 | "List live agents in the current root thread tree. Optionally filter by task-path prefix." |

**What changed between generations.** v1 is parent-to-child: a coordinator spawns, steers with `send_input`, blocks on `wait_agent` for a final status and closes. v2 separates the two things a message can do. `send_message` only queues, `followup_task` queues and starts a turn, and `interrupt_agent` is its own verb. v2 also lets any agent address any other by canonical path. The `spawn_agent` description spells it out: an agent at `/root/task2/task_3` "would only be able to communicate with this agent via its canonical name `/root/task1/task_3`", and "it will be able to send you and other running agents messages". Closing is gone from v2; idle children are unloaded by the residency logic instead.

**Namespacing and Code Mode.** v2 tools live in a configurable namespace, `collaboration` by default, so the model calls them as `functions.collaboration.spawn_agent`. They are deliberately absent from Code Mode's `functions.exec` namespace; the shared usage hint tells the model to call them only as direct tool calls. A `disable_direct_message` config switch removes `send_message` and `followup_task` while keeping spawning and automatic child results, and `disable_native_tools` hides every native tool so a host can supply its own over the same runtime.

**What the coordinator is told.** Three pieces of developer-role text shape the model's behavior:

- The v1 `spawn_agent` description carries a long delegation playbook. Its headings are "When to delegate vs. do the subtask yourself", "Designing delegated subtasks", "After you delegate" and "Parallel delegation patterns". Representative rules: "Do not delegate urgent blocking work when your immediate next step depends on that result", "For code-edit subtasks, decompose work so each delegated task has a disjoint write set", and "Call wait\_agent very sparingly."
- The v2 shared hint in `prompts/src/multi_agent_instructions.rs` states the environment: "All agents share the same directory", "edits made by one agent are immediately visible to all other agents", and "There are N available concurrency slots, meaning that up to N agents can be active at once, including you." When `wait_agent` is enabled it adds "prefer longer waits (minutes) to avoid busy polling."
- Per-role descriptions from `core/src/agent/role.rs` are appended to the spawn tool so the model knows when to pick `explorer` or `worker`. The next sections cover those roles.

The fork choice is also in the tool. v2 `spawn_agent` takes `fork_turns`, either `all` or `none`. With `all` the child inherits the parent's full visible history and its model and reasoning effort, and model overrides are rejected. With `none` the child starts from the prompt alone, and the description warns this "may cause the agent to lack the context it needs".

## Control plane: spawn, deliver, wait, interrupt, close

Every collaboration tool ends in `LocalAgentControl`, and the controller does five things: it admits and starts child threads, resolves targets, moves messages through per-agent mailboxes, reports terminal results upward, and unloads or shuts down what is no longer needed. The modules under `core/src/agent/control/` map one to one onto those jobs.

**Spawning.** A v2 `spawn_agent` call goes through `core/src/thread_spawn.rs` to `prepare_agent_spawn_config` and then to `spawn_agent` in `control/spawn.rs`. The registry reserves a spawn slot, a unique nickname and the canonical path. A `SpawnGuard` "owns a provisional child until the spawn result can be returned without yielding", and the parent-child edge is written to the agent graph store before the guard is disarmed. The initial prompt is "delivered after a spawned agent acquires execution capacity", so a spawn can succeed while the child waits for a free slot. The child is a new thread in the thread manager with its own rollout file, which is what `resume_agent` later reopens.

**Resolving a target.** `control/target.rs` accepts either a raw thread ID or a reference. A reference is resolved against the caller's registered path with `AgentPath::resolve`, then looked up in the registry; a miss is the error "live agent path `…` not found". Because the lookup is against the whole session registry, any agent can name any other by canonical path.

**Delivery and wake modes.** `AgentControl::send` resolves the recipient, reloads it if its runtime was unloaded, and enqueues. Two wake modes exist in `core/src/agent/types.rs`: `QueueOnly` delivers "to the mailbox without starting an idle agent", `TriggerTurn` delivers "to the active turn or start work if the agent is idle". `send_message` and a child's completion report use the first, `followup_task` the second, and follow-ups "cannot target the root". The mailbox itself, `control/mailbox.rs`, is a `HashMap<ThreadId, Mailbox>` behind a mutex, each entry a `Vec` of pending mail plus a Tokio `watch` channel that flips to `true` while mail is waiting. Mail for an unloaded agent stays in the map, and eviction "transfers mail before releasing the recipient's residency guard".

**How a running agent reads its mail.** Each session's `InputQueue` in `core/src/session/input_queue.rs` subscribes to its own mailbox watch channel at construction. Mail is drained into turn input at two points. At the start of every turn, `tasks/mod.rs` calls `drain_mailbox_input_items`, so queued mail reaches the model when the agent next wakes. During a turn, `session/turn.rs` checks for pending mail after each model response; by default it preempts, and the comment explains the alternative: "Hosts can keep the current response intact and deliver mail before the next model request instead of cutting off its remaining tool calls." The `defer_mailbox_preemption` feature selects that gentler path. Delivery converts each message into attributed developer input that names the sender's path, so the model always sees who wrote it.

**Completion reports.** When a child's turn reaches a final status, `control/completion.rs` builds a completion message from the child path to the parent path and sends it `QueueOnly`. If the child errored with `TooManyDenials`, the text becomes "Agent interrupted by Guardian" instead. The controller also emits a `SubAgentActivity` item of kind `Completed` to the thread that initiated the work, which can differ from the parent when a follow-up came from elsewhere in the tree. The module header is candid about guarantees: "Delivery remains best effort; metrics distinguish queue acceptance from delivery failure."

**Waiting.** v2 `wait_agent` in `multi_agents_v2/wait.rs` waits on the input queue's activity channel, which fires for mailbox updates or steered user input, under a timeout clamped to the configured range. Defaults are a 10 second minimum, a 30 second default and a one hour maximum. It returns which agents have updates and leaves the content for the next model request. v1 `wait_agent` instead waits for named agents to reach a final status and returns those statuses.

**Interrupt, resume, close.** `control/interrupt.rs` applies the v2 rules: "Root and self targets are rejected. An unloaded or already-dead runtime is a successful interruption; this operation never reloads it." `control/resume.rs` "reopens an agent only when its runtime is absent". v1 `close_agent` in `control/legacy.rs` marks the spawn edge `Closed` in the graph store and shuts down the agent plus every live descendant reachable in the in-memory tree. v2 has no close tool; `control/residency.rs` unloads exact idle children on its own and `control/execution.rs` tracks running capacity through a permit whose destructor releases the slot.

**What the UI sees.** Each tool call is published as a `CollabAgentToolCall` item with a status of in progress, completed, failed or interrupted, and each child's lifecycle as `SubAgentActivity` items of kind started, interacted, interrupted or completed. The terminal UI's `/subagents` picker and the app server's agent dashboard are built from these items, not from the mailbox.

## Roles and custom agents

A role is a bounded set of overrides layered onto a copy of the parent's configuration. The header of `core/src/agent/role.rs` states the rule: "Roles may customize the child or reduce its capabilities, but never replace the parent session's authority." Sandbox mode, approval policy, working directory and model provider always come from the parent turn.

**Built-in roles.** Three are compiled in, and their descriptions are appended to the `spawn_agent` tool so the model can choose:

| Role | Description given to the model | Config layer |
| --- | --- | --- |
| `default` | "Default agent." Used when a spawn omits `agent_type`. | none |
| `explorer` | "Use `explorer` for specific codebase questions. Explorers are fast and authoritative." The model is told to trust explorer results without re-verifying, to spawn several in parallel for independent questions, and to reuse an explorer for related ones. | `core/assets/agent/builtins/explorer.toml`, which is an empty file in this checkout |
| `worker` | "Use for execution and production work." The model must assign explicit file ownership, and must tell workers they "are not alone in the codebase" and should not revert others' edits. | none |

A fourth role, `awaiter`, for babysitting long-running commands, is present in the source but commented out with the note "Awaiter is temp removed".

**User-defined roles.** Two declaration forms are merged by the `agent-roles` crate, layer by layer in config precedence order, with duplicate names in one layer rejected:

- A table in `config.toml`: `[agents.researcher]` with `description`, an optional `config_file` resolved relative to that `config.toml`, and optional `nickname_candidates`.
- A standalone TOML file in the `agents/` directory beside a `config.toml`, which is `~/.codex/agents/` for the user layer and `.codex/agents/` for a project layer. The file must define a non-blank `developer_instructions`; `name` defaults to the file name, and the rest of the table is the role's config layer.

**What a role may set.** `AgentRoleOverrides` in `role.rs` lists the accepted keys: `developer_instructions`, `model`, `model_reasoning_effort`, `model_reasoning_summary`, `model_verbosity`, `personality`, `service_tier`, a `features` map of booleans, and `skills`. Anything else in the file is ignored for authority purposes. A user role with the same name as a built-in replaces it.

**How the child's config is assembled.** `prepare_agent_spawn_config` in `core/src/agent/child_config.rs` runs these steps in order:

1. Copy the parent's effective config and refresh it with the invoking step's model and reasoning settings and the live turn's approval policy, sandbox and working directory. The doc comment warns that skipping this "can send the child agent out with the wrong provider or runtime policy."
2. Apply `model` and `reasoning_effort` requested on the spawn call. At most five model overrides are offered in the tool schema, and `agents.default_subagent_model` and `agents.default_subagent_reasoning_effort` fill in when the call names none.
3. Apply the role, unless this is a full-history fork. v1 rejects a role on a full fork outright; v2 allows an explicit role on a fork and otherwise inherits the parent's developer instructions.
4. Apply the routing service tier, then copy runtime-only turn state so the child agrees with its parent about approvals, sandboxing and `cwd`.

**Forks.** `core/src/agent/history.rs` prepares the history a `fork_turns = "all"` child inherits. With `preserve_fork_prefix`, on by default, the child keeps the parent's model-visible history byte for byte and appends its own instructions, which lets the provider reuse the parent's cached prefix. A fork inherits the parent's model and effort and refuses overrides.

**Nicknames.** Each spawned agent gets a human-facing nickname from the role's `nickname_candidates` or a built-in list, reserved uniquely per session by the registry. Nicknames appear in the UI; canonical paths are what agents use to address each other.

## Limits and safety

The tree is bounded in three ways: how many agents may exist or run, how deep they nest, and how many tokens the whole session may spend. Two further mechanisms, Guardian review and sender provenance, keep a child from acquiring authority its parent never had.

| Limit | v1 | v2 | Where |
| --- | --- | --- | --- |
| Open agent threads per session | `agents.max_concurrent_threads_per_session`, default 6, counted by the registry at spawn | Same key plus one for the root, default 4 "concurrency slots" including the root, enforced on running turns by an execution permit | `config/mod.rs`, `control/execution.rs` |
| Nesting depth | `agents.max_depth`, default 1, so children cannot spawn | No depth limit; the config comment says the key is "Ignored by V2" and the tool tells the child it can spawn its own sub-agents | `config_toml.rs`, `registry.rs` |
| Wait timeout | 30 seconds default | 10 second minimum, 30 second default, one hour maximum, all configurable under `features.multi_agent_v2` | `multi_agents_common.rs` |
| Token budget | none | `features.rollout_budget`: a shared weighted budget across the tree with `limit_tokens`, reminder thresholds and `enforce_limit`, still under development | `features/feature_configs.rs`, `control/budget.rs` |

**Capacity, not just count.** In v2 a spawn can be accepted while no slot is free. The child's first prompt waits until `ensure_execution_capacity` grants a permit, and the registry's residency logic unloads idle children so their slots return. The `AgentControl` doc notes that admission is advisory and "does not atomically reserve capacity", which is why the model is told to prefer long waits over polling.

**Budget accounting.** `record_usage` on the controller is called once per inference response, compaction included, and `SessionBudgetExceeded` is a distinct error meaning "the usage was recorded and the shared budget is now exhausted." Reminders are injected into an agent's history and acknowledged only after insertion, so a reminder cannot be lost between a check and a write.

**Guardian.** Guardian is Codex's automatic reviewer for approval prompts, enabled by the `guardian_approval` feature and configured under `auto_review`. In the agent tree it has two jobs. First, `control/user_authorization.rs` "projects bounded retained root evidence for worker reviewers": when Guardian reviews a worker's action it is shown what the user actually said and authorized at the root, selected by source order, with explicit omissions rather than inferred permission. The companion fragment tells the reviewer to "not infer permission from missing evidence." Second, a child that is stopped for repeated denials ends with `TooManyDenials`, and its parent receives "Agent interrupted by Guardian" instead of a normal completion.

**Sender provenance.** `control/sender_context.rs` captures the genuine instructions behind a host-delivered task message, and its header draws the line: "ordinary tool results and quoted delegation text cannot establish sender provenance." In other words, text a model pastes into a tool result cannot impersonate a sender. Every delivered message is rendered with its sender's canonical path, and `AgentMessage` keeps provider-encrypted content distinct from plaintext so a child cannot smuggle instructions by relabeling them.

**Inherited authority.** The child's sandbox, approval policy and working directory are copied from the live parent turn on every spawn and reload, and roles cannot override them. Permission decisions therefore never widen as work moves down the tree. Interrupts obey the same shape: a child can interrupt its own children but never the root or itself.

**Residency and shutdown.** Idle v2 children are unloaded with their mail retained, and `AgentTreeShutdownState` in `control/runtime.rs` records teardown failures per phase so a failed shutdown is reported rather than silently dropped. Orphaned work is prevented structurally: a child's turn is bound to the parent that created it, and the thread manager's `list_agent_subtree_thread_ids` lets a host enumerate everything under a root.

## The agent message board

The message board is a second communication channel beside direct mail: a per-session forum with named channels, threads, replies and subscriptions, which any agent in the tree can read or post to. It landed in late September 2026 and is still gated behind the `agent_message_board` feature, which is marked under development and off by default. Direct messages tell one agent something; the board lets a group keep a shared record that survives unloads and restarts.

**Crates.** `message-board/` holds the `AgentMessageBoard` trait, the request and response types, three backends and the tools. `ext/agent-message-board/` installs those tools into a runtime, and `agent-message-board-client/` is the HTTP client for a remote board. `core/src/agent_message_board.rs` is the adapter that "bridges the board extension to the selected controller, clock and active-turn services."

**Backends.** `install_agent_message_board` picks one at startup:

| Backend | Storage | Selected when |
| --- | --- | --- |
| Local | SQLite file `agent_message_board_1.sqlite` in the Codex state database directory, one board per root session, with tables for channels, posts, subscriptions, opt-outs, templates and deleted boards | The board feature and `multi_agent_v2` are both on, or a host supplies an explicit `LocalBoardConnection` |
| In-memory | Process memory, shared by every agent in a tree, nothing written to disk | `features.multi_agent_v2.message_board_in_memory`, described as for "a training session, including ephemeral sessions" |
| Remote | An HTTP service with `POST /members` to register the session's agents, `POST /call` for operations and `POST /notifications` opening a Server-Sent Events stream for one turn | `features.multi_agent_v2.message_board_remote` with a `url` and a `bearer_token` or `bearer_token_env_var`; the config comment calls it "a board provisioned by the research host" |

The local backend's header gives its consistency model: "Immediate transactions serialize mutations across independently opened handles", and "accepted posts survive runtime unload and process restart."

**Tools.** `message_board_tools` creates eleven model tools, named in `message-board/src/tools/selection.rs`: `create_channel`, `upsert_channel`, `get_channels`, `list_threads`, `search_posts`, `read_thread`, `read_post`, `subscribe`, `unsubscribe`, `post` and `append`. Agents are addressed the same way as in direct messaging, by "an absolute agent path or a reference relative to you". `post` starts a thread or replies, and `agents_to_notify` sends a one-time notice to up to 256 named agents without subscribing them. `append` is the silent variant: it "does not subscribe anyone or send notifications, including to existing subscribers", meant for storing evidence rather than talking.

**Subscriptions and fanout.** Channel subscriptions cover new top-level posts, thread subscriptions cover replies, and the two are independent. Creating a channel subscribes its creator; posting subscribes the author to that thread unless the author explicitly unsubscribed earlier, and that opt-out is remembered in its own table. Any member may change another member's subscription. The host contract in `host.rs` fixes what a notification may do: it is "accepted only while a running turn still accepts mailbox delivery; otherwise they are skipped without being queued", and it "must not start a new turn or reopen a finalized answer." The core adapter implements that by checking the recipient's active turn and returning `SkippedInactive` when there is none. The `subscribe` tool tells the model the consequence plainly: "Notifications only reach agents with a running turn; missed notifications are not saved." A notice carries the author's path and a bounded text preview; the full post is fetched with `read_post`.

**Budgets and limits.** Every tool response is valid JSON within 8,000 bytes and the call's output budget; reads shrink their page and previews to fit, and a mutation is refused rather than performed when the budget cannot hold its acknowledgement. Posts are capped at 64 KiB, channel names at 128 bytes, descriptions at 512 bytes, and a single read at 20,000 characters, with `read_post` continuing from `next_offset_chars`. Request IDs are derived from the turn and tool call so a retried `post` returns the same metadata instead of a duplicate.

**Permissions.** `permissions.rs` exposes effective permissions rather than an ACL: board-level `create_channel`, `edit_metadata` and `manage_permissions`, and per-channel `read`, `post`, `reply` and `edit_metadata`, with the note that "replying does not imply permission to start a thread." A host can hand a runtime a read-only connection, and Guardian reviewers get exactly that: the README pairs a `read_only()` connection for the Guardian with a `read_write()` one for the writer. Connections are per runtime and "not database ACLs or inherited through `spawn_agent`". Denials come back as structured `PermissionDenied` values with the action and resource named.

**Templates.** A host can pre-create channels before any agent starts with `configure_local_board`, driven by a version 1 JSON template and exposed through `just agent-board-config`. Identical templates may be retried; a conflicting template or a board that was already used without one is rejected.

## Walkthrough: one worker, start to finish

The steps below trace a v2 session in which the root agent delegates a test fix, nudges the worker once, and collects the result. File references are to `codex-rs`.

1. **The root decides to delegate.** Its developer context already contains the v2 role instructions, the concurrency slot count and the role descriptions, so it calls `functions.collaboration.spawn_agent` with `task_name = "fix_tests"`, `agent_type = "worker"`, `fork_turns = "all"` and a prompt naming the files it owns.
2. **The handler prepares the child.** `multi_agents_v2/spawn.rs` hands off to `thread_spawn::spawn`, which calls `prepare_agent_spawn_config`. The child's config is the root's effective config with the step's model, the live approval policy, sandbox and `cwd`, then the `worker` role on top. Because this is a full fork, model overrides are refused and the parent's visible history is copied with its prefix preserved.
3. **The controller admits it.** `LocalAgentControl::spawn_agent` reserves a registry slot, the nickname and the path `/root/fix_tests`, writes an `Open` edge to the agent graph store, and creates a new thread with its own rollout. The tool returns the canonical name and nickname at once; the first prompt is queued until an execution slot is free.
4. **The worker runs.** Its thread starts a turn with the forked history plus its own developer instructions, which name its canonical task. It edits files in the shared working directory. Every approval prompt it raises goes through the inherited policy, and through Guardian if `guardian_approval` is on.
5. **The root keeps working, then waits.** Following the delegation playbook, the root does non-overlapping work. When it needs the result it calls `wait_agent` with a long timeout; `multi_agents_v2/wait.rs` parks on the input queue's activity channel.
6. **The root sends a correction.** It calls `send_message` to `fix_tests` with "also update the fixture". `message_tool.rs` resolves the reference against `/root`, and `AgentControl::send` enqueues it `QueueOnly` into the worker's mailbox, flipping the mailbox watch to true. The worker's turn notices pending mail after its current model response and, with preemption on, drains it before the next request. The model sees a developer message headed `Message Type`, `Task name`, `Sender: /root` and the payload.
7. **The worker finishes.** Its turn ends with `AgentStatus::Completed(Some(summary))`. `control/completion.rs` formats a `FINAL_ANSWER` message from `/root/fix_tests` to `/root`, sends it `QueueOnly`, and emits a `SubAgentActivity` item of kind `Completed` so the UI can update the agent panel.
8. **The root wakes.** The completion mail flips the root's mailbox watch, `wait_agent` returns "fix\_tests has updates", and the next model request begins with the drained mail as input. The root reads the summary and integrates the changes.
9. **The worker is parked.** No `close_agent` exists in v2. The worker's runtime stays loaded until the residency logic unloads it as idle; its identity, path and any later mail persist, so a `followup_task` days later would reload it through the root and start a new turn with that history.

If the worker had hit `TooManyDenials`, step 7 would deliver "Agent interrupted by Guardian" instead, and step 8 would show the root the denial text. If the board feature were on, the worker could also `post` its findings to a channel and the root, if subscribed and mid-turn, would receive a bounded preview without a new turn starting.

## Comparison with Claude Code agent teams

The two systems solve the same problem with opposite process models. Codex keeps every agent inside one Rust runtime as a thread in a tree; Claude Code runs each teammate as a full session, in-process or in its own terminal pane, and coordinates through files on disk. Most of the differences below follow from that one choice. The Claude Code column is drawn from Anthropic's documentation on [agent teams](https://code.claude.com/docs/en/agent-teams), [subagents](https://code.claude.com/docs/en/sub-agents), [cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging) and [running agents in parallel](https://code.claude.com/docs/en/agents), with release dates taken from the [Claude Code changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md).

| Aspect | Codex, this checkout | Claude Code agent teams |
| --- | --- | --- |
| Unit of an agent | A thread in the same `codex-core` process, sharing the working directory and sandbox | A separate Claude Code session with its own context window; split-pane mode is a separate process |
| Addressing | Canonical paths in a tree, `/root/task1/task_3`, relative references resolved against the caller | Names assigned at spawn, `name@team`, plus `main` |
| Direct messaging | In-memory per-agent mailbox behind a mutex and a watch channel; `send_message` queues, `followup_task` wakes | JSON inbox file per agent under `~/.claude/teams/{team}/inboxes/`; one `SendMessage` that wakes idle agents |
| When a busy agent reads mail | After the current model response, by default preempting remaining tool calls; `defer_mailbox_preemption` waits for the next boundary | Between tool calls during a turn, never interrupting a running tool |
| Group communication | Message board with channels, threads, subscriptions and fanout, SQLite or remote, feature-gated | None built in; the shared task list and broadcast-by-name serve that role |
| Shared work tracking | None; coordination is by messages and completion reports | Shared task list with file-locked claiming and dependency unblocking |
| Nesting | v2 children may spawn their own agents; v1 capped at depth 1 | Teammates cannot spawn teammates; subagents nest to three levels |
| Concurrency | 4 slots including the root by default; capacity permits, idle children unloaded | No hard cap; 20 concurrent subagents per session; cost guidance instead |
| Persistence | Spawn edges in a SQLite graph store, per-thread rollouts, board posts in SQLite | Team config and task directories on disk; in-process teammates do not survive resume |
| Authority of a message | Rendered as a developer message with the sender's path; sender provenance cannot be forged from tool output | Receiver is told the message is from another session, not the user; cannot approve permissions; auto-mode classifier screens it |
| Supervision | Guardian reviews approvals with root evidence; `TooManyDenials` stops a child | Permission prompts bubble to the lead; hooks `TeammateIdle` and `TaskCompleted` act as quality gates |
| Cross-process reach | Remote board over HTTP and SSE for hosted runs | Cross-session messaging over Unix sockets to other local sessions, and via Anthropic servers to other machines |

**Where they converge.** Both ended up with the same verbs and even the same names: `spawn_agent`, `send_message`, `list_agents`, `wait_agent` against `Agent`, `SendMessage`, `ListAgents`. Both deliver completions as messages into the parent's input rather than as tool return values, both make the receiver aware of who sent a message, and both refuse to let a message carry user authority. Both also arrived at a two-level design: a hub-and-spoke default for cheap workers, and peer messaging for cases that need discussion.

**Where they differ in spirit.** Codex optimizes for a hosted, measured research setting: concurrency slots, weighted token budgets, Guardian evidence, atomic retry IDs, remote boards "provisioned by the research host". Claude Code optimizes for a developer watching a terminal: human-readable inbox files, tmux panes, a task list you can read, and hooks you can script. Codex's board is the richer group primitive; Claude Code's task list is the richer coordination primitive.

**Chronology.** Codex's v1 collaboration tools landed in January 2026 and Claude Code's agent teams with peer messaging on 5 February 2026. Codex's v2 with path addressing and `send_message` followed in March 2026, and its message board in September 2026, so peer messaging appeared first in Claude Code and group channels first in Codex.

## File index

Start with the trait and the tool spec, then follow the control modules in the order a spawn runs. Paths are under `~/git/codex/codex-rs`.

| Topic | Read these files |
| --- | --- |
| The contract | `core/src/agent/api.rs` for the `AgentControl` trait and request types; `core/src/agent/types.rs` for wake modes and metadata |
| Paths and identity | `protocol/src/agent_path.rs`; `SubAgentSource` and `AgentStatus` in `protocol/src/protocol.rs`; `core/src/agent/registry.rs` |
| Tool schemas and prompt text | `core/src/tools/handlers/multi_agents_spec.rs`; `prompts/src/multi_agent_instructions.rs`; `core/src/context/multi_agent_usage_hint.rs`; selection logic in `core/src/tools/spec_plan.rs` |
| v1 handlers | `core/src/tools/handlers/multi_agents/` with `spawn.rs`, `send_input.rs`, `wait.rs`, `resume_agent.rs`, `close_agent.rs` |
| v2 handlers | `core/src/tools/handlers/multi_agents_v2/` with `spawn.rs`, `message_tool.rs`, `send_message.rs`, `followup_task.rs`, `wait.rs`, `interrupt_agent.rs`, `list_agents.rs` |
| Spawn path | `core/src/thread_spawn.rs`, `core/src/agent/child_config.rs`, `core/src/agent/history.rs`, `core/src/agent/control/spawn.rs`, `control/spawn_guard.rs` |
| Delivery and mailboxes | `control/target.rs`, `control/mailbox.rs`, `control/delivery.rs`, `core/src/agent_communication.rs`, `core/src/session/input_queue.rs`, the mailbox preemption block in `core/src/session/turn.rs` |
| What the model sees | `core/src/context/inter_agent_message.rs`, `core/src/context/inter_agent_completion_message.rs`, `core/src/session_prefix.rs` |
| Completion, interrupt, resume, close | `control/completion.rs`, `control/interrupt.rs`, `control/resume.rs`, `control/legacy.rs`, `control/residency.rs`, `control/execution.rs` |
| Persistence | `agent-graph-store/src/store.rs` and `types.rs`; `local_agent_graph_store_from_state_db` in `core/src/thread_manager.rs` |
| Roles | `core/src/agent/role.rs`; `agent-roles/src/loader.rs` and `agent_role_config.rs`; `AgentsToml` in `config/src/config_toml.rs` |
| Limits and budgets | `DEFAULT_*` constants near line 260 of `core/src/config/mod.rs`; `control/budget.rs`; `RolloutBudgetConfigToml` and `MultiAgentV2ConfigToml` in `features/src/feature_configs.rs`; the feature table in `features/src/lib.rs` |
| Guardian in the tree | `control/user_authorization.rs`, `control/sender_context.rs`, `control/root_handoff.rs`, `core/src/context/guardian_sender_messages.rs`, `ext/guardian-reviewer/` |
| Message board | `message-board/src/api.rs`, `host.rs`, `permissions.rs`, `tools.rs`, `tools/spec.rs`, `local/pool.rs` for the schema; `core/src/agent_message_board.rs`; `ext/agent-message-board/README.md`; `agent-message-board-client/src/client.rs` |
| Tests that double as specs | `core/src/agent/control_tests.rs`, `core/src/tools/handlers/multi_agents_tests.rs`, `core/tests/suite/scenarios_agent_message_board.rs` |

Two external references complete the picture: the merged pull requests [openai/codex#46959](https://github.com/openai/codex/pull/46959) and [openai/codex#49267](https://github.com/openai/codex/pull/49267) describe the board's design intent, and OpenAI's [subagents documentation](https://learn.chatgpt.com/docs/agent-configuration/subagents) covers the user-facing surface without any of the internals above.
