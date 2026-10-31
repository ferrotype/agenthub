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
  loops. A run's **Checks** tab keeps what needs you (unresolved failures: retry, or waive with a
  reason) apart from the compact history of every recorded round; a command check can be run again on the
  current code as a new attempt that never changes the run's outcome. Built in: `design-review` (an architect writes a solution design, the reviewer
  challenges it until it approves), `plan-implement-review` (a structured plan, reviewed by the
  reviewer against the repository before the implementer executes it, then reviewed increments),
  `implement-review` (implementer / reviewer until approved, optional `gh pr review`), `ping-pong`
  (roles alternate every turn), `relay`, `review-only`. Roles can be swapped mid-run; a run can be
  advanced to any step by hand.
* **Parallel alternatives.** `parallel-research` and `parallel-implementation` use one coordinator
  and 2–12 independent workers. Choose models and existing or fresh sessions per role, provide
  optional instructions for each worker, and let the coordinator prepare a shared brief. Worker
  runs execute concurrently, then the coordinator compares their results and the run waits for
  your choice. Implementation defaults to one worktree per role; workers cannot share an editing
  folder. Selecting an alternative records your decision and keeps its files; it does not merge.
* **Session usage.** Session lists and conversations show reported token consumption and estimated
  API cost when a model price is known. A run's **Usage** tab separates this run's portion from
  session lifetime totals (excluding subagents) and shared Hub overhead. Collection is incremental
  and durable in SQLite. Only direct session transcripts are counted; Claude subagent files and
  Codex helper threads are excluded.
  Cached and reasoning tokens are not added twice. Missing transcripts/prices stay unavailable.
  Run attribution currently uses binding time windows and is labelled partial; estimates are not
  subscription charges. See [usage details and limits](docs/api.md#usage-accounting).
* **Structured artifacts.** Plans, reviews and designs are JSON blocks that follow a schema
  (`flows/schemas/plan.v1.json`, `review.v1.json`, `design.v1.json`); the prompt carries the
  format guide (`flows/blueprints/*.md`, injected as `{{blueprint.plan}}` …). A `schema` check
  validates the block and keeps the artifact on the run (`run.artifacts`, rendered on the run
  page and available to later prompts as `{{artifacts.plan}}`, `{{artifacts.review}}`,
  `{{artifacts.design}}`); `route.field` routes on a field of it, e.g. the review `verdict`
  (`approve` / `changes_requested` / `blocked`). A malformed block loops back to a short
  "fix the format" step with the validator's itemised errors; no model judges content, and the
  hub's own model is never asked whether a plan or a review is good. Every validated artifact is
  stored as an immutable revision addressed by id (`/api/artifacts`; an owner amendment is a new
  revision with the original kept), and every step visit is a step execution that is completed
  exactly once — by the turn-final message or through `POST /api/runs/:id/executions/:xid/complete`
  with a published artifact — with its effects resumed after a hub restart instead of repeated.
* **Human gate.** The `humanReview` select offers `off`, `findings` (non-approval or any items), and
  `all` across the three structured built-ins; `plan-implement-review` also offers `plan-findings`
  and `plan-all`. Findings appear as readable cards with reversible Keep/Drop, on-demand Edit,
  an owner note and Add an item. Inspect a code finding beside its numbered source excerpt, or
  switch to the implementer's staged + unstaged Diff and untracked files. Context is live and
  refreshed explicitly; it is not the source snapshot reviewed by the agent. Plan/design findings
  have no automatic code excerpt. Pass on sends the kept findings, Approve selects the approval
  route, and Return asks the reviewer to revise with your note. Approval still respects failed checks.
  The reviewer's original stays in the run next to what you passed on; a paused run never raises a
  stall alert, and stop / advance still work on it.
* **Thinks with an LLM** (pi-ai, `@earendil-works/pi-ai`): after every turn a cheap model
  (`openai-codex/gpt-5.6-luna` through your ChatGPT plan by default, or an AI gateway model via
  `AGENTHUB_MODEL`) writes a gist/state for the turn, keeps a rolling summary per session, refreshes
  a cross-session digest ("what is everyone doing, who needs me"), judges `llm` checks, routes
  `llm` routes, and answers questions about the current state. The same model gives each session a
  stable **topic** (once, from its first prompts; renameable). During a long working turn, the
  session summary refreshes after new activity, at most once every two minutes, using recent
  progress and tool activity. The conversation shows live status separately from the summary and
  marks an older snapshot as out of date. It also writes a 1–3 sentence **hub
  summary** above long run messages (the original stays whole, one call per message, generated on
  demand for older history), and a short summary of each run's task (when the run starts, or when an
  older run is first opened; the original prompt stays whole on the run's Task tab), and a short
  **title** for each new run from its task (the run starts under its task's first line, the model's
  name replaces it a moment later; edit it any time from the run header, and a title you set is kept
  for good). Without an LLM, topics stay *Uncategorized*, runs keep their fallback titles and nothing
  is invented.
* **Organizes sessions**: group the Sessions list by project, repository (the main checkout, so
  worktrees of one repo group together and two repos with the same folder name do not), full
  folder, topic, flow run (every run a session served, ended ones included), agent, model or status,
  then by a second and third level; groups collapse, and the choice is kept in the browser. Each
  session shows the model it reports (from hooks or its transcript), or the one it was started with.
* **Knows git**: repos and worktrees (which agent works in which worktree), dirty/ahead/behind,
  recent commits, open PR via `gh`; creates/removes worktrees and spawns agents into them.
* **Alerts**: permission prompts, failed checks, sessions that look blocked, runs that end.
* **Delivers** a message into a session through the best available path, in this order:
  1. *held Stop hook* — for fresh CLI roles the hub launched (always), and for bound sessions when the
     run was started with *hold*: the session's Stop hook is kept
     open and answered with `{"decision":"block","reason":<message>}`, which both tools treat as
     the next instruction;
  2. *mailbox* — an idle Claude session is woken by its background `asyncRewake` hook;
  3. *codex queue* — `codex queue --thread <id> --message …` for an idle Codex session;
  4. *outbox* — injected as `additionalContext` at the session's next prompt (or as a `block` at
     its next Stop if it is working right now). When a run message ends up here the hub raises an
     alert, because the flow is now waiting for a human to type.
  Fresh CLI roles are held by default (a one-shot `claude -p` / `codex exec` would exit between
  steps otherwise). Bound existing sessions and assisted desktop roles are **not** held unless the
  run sets *hold* (desktop roles never are): they go idle between turns (you can keep typing in
  them) and show as *waiting for partner* in the UI while their run expects the other session.
* **Mute** a session (conversation header or `POST /api/sessions/:id/mute`): its turn-final
  messages are not relayed into flows and hub deliveries wait in its outbox; unmuting flushes
  them through the mailbox or Codex queue.
* **Spawns** new sessions on request (`codex exec --json`, `claude -p`, `claude --bg`), with a model
  picker per tool: your configured default, the models known on this machine (Claude's aliases from
  `claude --help`, Codex's local model cache) or any model ID.
* **Launches a fresh session per flow role** (the run wizard's default): the hub starts `claude -p`
  or `codex exec` in the folder you pick, binds each session when its first hook arrives, keeps it
  alive between steps by holding its Stop hook, and starts the flow only when every role has
  registered — the launched session's startup turn (it only replies READY) never advances the flow. A process that
  cannot start, exits early or stays silent fails the run visibly and every process the run launched
  is stopped. Claude gets `--permission-mode auto` by default (classifier-reviewed; never `bypassPermissions`); Codex keeps
  your configured sandbox or gets `workspace-write` (never `danger-full-access`). Existing live
  sessions can still be bound per role. Fresh roles can share the folder you pick (default), share
  one **new worktree** (recommended for implement/review: both see each other's changes), or get
  **a worktree each** (isolated: work reaches another role only when you merge or cherry-pick its commits into that role's branch, or hand it over). The wizard
  shows the repository, base, branches and paths before launch; the hub validates them first and
  never removes or merges a run's worktrees.
* **Keeps its own archive** in SQLite (`~/.agenthub/state.db`): every hook message in full (the UI
  shows the latest 400 per session, clipped at 40k characters; older ones and full texts load on
  demand), plus a cache of the transcripts of flow-bound sessions. Both survive forgetting the
  session, deleting the run and the CLIs pruning their own logs. Each run's page shows its full
  message history and cached transcript, paginated. Exact guarantees and limits:
  [docs/api.md → Run archive](docs/api.md#run-archive-what-is-complete-and-what-is-not).

Desktop apps (assisted): a role can also start in the ChatGPT/Codex app or Claude desktop. The run
page gives you the app's documented deep link (`codex://threads/new?path=…&prompt=…`,
`claude://code/new?folder=…&q=…`) with the folder and the hub's startup prompt prefilled, including
a startup token. You press Send (Claude also asks you to confirm the folder); the role registers
when that prompt reaches the hub through the app's hooks. The apps keep their own model and
permission/sandbox settings, and the hub cannot stop their threads. The CLI providers remain the
automatic default.

Nothing here uses undocumented APIs. Everything goes through hooks, public CLI commands and git.

## Install

For a macOS launchd service using the newest locally installed Node 24 through
nvm, use the [stable launcher setup](docs/launchd.md). The service runs
`agenthub start`; large instructions use `agenthub instruction read`.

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
* **Codex threads without hooks** are still discovered, every 30 s, from `~/.codex`:
  * Codex's own thread catalog — `~/.codex/state_<n>.sqlite` (ChatGPT desktop app) and
    `~/.codex/sqlite/state_<n>.sqlite` (older builds, CLI) — lists every **unarchived user thread
    regardless of age**, including chats whose rollout file is not stored locally (older
    paginated-history chats). The hub opens these read-only, reads only thread metadata (id, name,
    first-prompt title, folder, model, timestamps, source, archived flag; never messages), and never
    writes them. Archived threads and Codex's own sub-agent/helper threads are skipped; forks you
    made stay listed. A thread in several catalogs (or also in a rollout) is one session. A session
    the hub already has is hidden from the lists when Codex archives it (its record and history stay;
    not while its hooks are live or it holds a run role) and shown again only when a readable catalog
    reports it unarchived; one the catalog identifies as a helper is marked a helper, and one it
    classifies as a user thread (`thread_source` user) is listed whatever its rollout header says — a
    fork naming its parent, or a chat whose header still has a `thread_spawn` sub-agent source —
    including one an earlier hub version recorded as a sub-agent helper. That classification stands
    while no catalog row explicitly says otherwise (an unreadable catalog, or one without
    `thread_source`); when two catalogs disagree, the newer row that states a classification decides.
    App helper threads (recognised by their prompt) stay hidden.
  * Rollout files under `~/.codex/sessions` modified in the last `AGENTHUB_CODEX_DISCOVER_DAYS` days
    (3) are the fallback when no catalog can be read (missing, locked, another schema) and supply
    threads the catalog does not list yet. Older rollouts are not scanned.

  They are listed like Claude's registry sessions — name (the catalog name the desktop app shows,
  else the session-index title, else the first line of the first prompt), folder, model, origin
  (ChatGPT app, TUI, `codex exec`), idle while recently active, ended (**Inactive**) otherwise. The
  transcript is readable when the rollout file exists; a thread without one says *no local
  transcript*. Names set in AgentHub and forgotten sessions are kept as they are (discovery does
  not bring a forgotten thread back; its own hooks do). `AGENTHUB_CODEX_DISCOVER_DAYS=0` turns all
  Codex discovery off. A discovered inactive thread can be bound under **Existing session**, but
  nothing runs until you resume that chat in Codex: the run queues its step and delivers it on the
  thread's next prompt. Discovered threads become live the moment one of their hooks fires. A message sent to one goes into Codex's own per-thread queue, which a running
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

## MCP server (artifact handoffs by id)

Roles can publish plans, reviews and designs through AgentHub's MCP server and read them by id,
instead of pasting JSON blocks into every handoff. Install the server for the client you use (one
client at a time; the installer never edits every application at once):

```bash
node cli/agenthub.mjs mcp install --client codex             # Codex CLI and the ChatGPT/Codex app: ~/.codex/config.toml
node cli/agenthub.mjs mcp install --client claude-code       # claude mcp add --scope user (or --scope local --project <dir>)
node cli/agenthub.mjs mcp install --client claude-desktop    # claude_desktop_config.json; restart the app
node cli/agenthub.mjs mcp doctor --client codex              # installed, hub reachable, credential accepted, bridge handshake
node cli/agenthub.mjs mcp uninstall --client codex           # removes exactly the entry it wrote
```

The bridge (`mcp/agenthub-mcp.mjs`, no dependencies) is copied to `~/.agenthub/mcp/` with a profile
and a client credential (mode 0600) that never enters an agent prompt; the client is pointed at that
copy through a stable launcher on macOS/Linux: Node 24 on PATH first, then the newest locally
installed nvm 24. If neither is available, it checks common package-manager locations and the
Node executable used at installation (only if it is still Node 24). This last fallback lets GUI
clients work with other Node managers and a minimal PATH. Native Windows keeps direct Node startup.
The hub home travels as an argument (`--home`), so a GUI client that
inherits no `AGENTHUB_HOME` still finds a custom home's profile and credential. Other tables and keys
in the client's configuration are kept as they are, and so is what you add to the installed entry
(`enabled = false`, `env = {…}`, a `[mcp_servers.agenthub.env]` table): an upgrade rewrites only the
command and args. An existing `agenthub` entry the installer did not write is reported, never
overwritten; one whose command or args were changed by hand since it was installed is reported too,
as is uninstalling an entry that carries settings of yours (`--force` rewrites our values or removes
the whole entry, subtables included); a value the installer cannot read is left for you to fix;
`--dry-run` previews the change.
Then start a run with *Artifacts: through the AgentHub MCP server*
(or `artifacts: "mcp"` on `POST /api/runs`): each role gets a one-use enrollment token in its first
prompt, calls `agenthub_session_connect` and `agenthub_session_probe`, and receives its first
instruction once the probe round-tripped. Steps that ask for a plan or review are finished with
`agenthub_artifact_publish` + `agenthub_step_complete`; later prompts name the artifact by id and the
role reads it with `agenthub_artifact_get` or pages its items. Tokens and handles are revoked on
swaps and at the end of the run; *Reissue enrollment* on the run page sends a fresh token.
Oversized instructions use `agenthub_instruction_read` for scoped, paged reads through the hub API.
Older bridges and sessions without a usable handle keep the public CLI reader fallback. Reading
never acknowledges peer deliveries or completes a step. Reinstall the bridge and connect with a
fresh enrollment to use the new tool; existing connect receipts retain their original capabilities.
`docs/api.md` (MCP) has the contracts and error codes.

Before unattended delegation, inspect the required tool grants without changing
settings or running a model:

```sh
agenthub mcp doctor --client codex --headless --cwd /path/to/project
agenthub mcp doctor --client claude-code --headless --cwd /path/to/project
```

This checks the fifteen connection/delegation/instruction/board tools in the configuration files it
reports. Configured grants and working bridge connectivity are separate from
effective runtime permission: managed policy and invocation overrides can still
change the result. Add `--json` for the per-tool assessment and source paths.

**Delegation between runtimes.** An ordinary Codex or Claude Code session can enroll itself
with `agenthub_agent_enroll`, using the session-bound ticket supplied by AgentHub's hooks.
It receives its coordinator handle directly; no extra coordinator or proxy session is needed.
The coordinator can launch several named workers in either runtime (`agenthub_agent_spawn`),
manage their tasks independently, and cancel one with `agenthub_agent_cancel` without stopping
the others. The default concurrency limit is 8; configure `AGENTHUB_AGENT_MAX_WORKERS` on the hub
to change it. With MCP and hooks installed, ask your session, for example: "Use AgentHub to
delegate the implementation and tests to separate Opus workers."

These tools require bridge 0.5.0 or later and the corresponding hub update. After upgrading
the checkout, restart the hub, rerun `agenthub mcp install --client codex` and/or
`agenthub mcp install --client claude-code`, then reload the client MCP connection. The
installer refreshes its copied bridge; it does not automatically add permission grants.

Workers discover their coordinator and siblings with `agenthub_agent_peers` and exchange
messages using `agenthub_agent_send` / `agenthub_agent_receive`. AgentHub supplies coordination
instructions so workers can share relevant dependencies, interface changes, conflicts, and
blockers without a separate user instruction for every exchange. Delivery is durable and
occurs at supported runtime opportunities; deciding when a message helps is model behavior.
Each worker reports its result (`agenthub_agent_complete`) as a
`[agenthub peer]` delivery that the coordinator acknowledges with the exact text (`agenthub_agent_acknowledge`). Workers
are labelled `agenthub:worker:<id>` (`claude --name`, Codex `thread/name/set`), never hidden; every
credential is bound to one attempt (process) and replaced on resume. A delivery moves from
`accepted` to `injected`; only acknowledgement makes it `consumed`, while stopping drops it
separately. An agent with an unacknowledged delivery and no live process is resumed by the hub
in its original session (`claude -p --resume`, `codex exec resume`) a
bounded number of times before the owner is told. `docs/api.md` (Agents) has the records, routes,
error codes, the recovery policy and its limits. Already-enrolled coordinators keep using
their handle and receive no further bootstrap tickets. Otherwise, if hook context has no
ticket, verify hooks are installed and start a new user turn; the shared MCP connection
cannot identify a session by itself. Owner HTTP enrollment can reissue a lost handle.

**Boards.** Agents share what they learn without messaging anyone: `agenthub_board_post` adds a
decision, interface change, gotcha or learning to the shared board, stamped by the hub with the
author's handle, run or tree, and the repository and commit of its working directory; a flow run
and a delegation tree each have a private board too (also status, question, note, task and result
posts). `agenthub_board_list` reads a board by cursor, `agenthub_board_get` one post rendered as
`[agenthub board]` data with no user authority, `agenthub_board_retract` withdraws your own post.
Nothing on a board is pushed to anyone; shared posts expire after 30 days (`AGENTHUB_BOARD_EXPIRY_DAYS`)
unless pinned. `docs/api.md` (Boards) has the routes and codes; `docs/board-design.md` the design.

**Review evidence.** Before a code review step is prompted, the hub snapshots the implementer's
workspace: every file that differs from the base the run started from (committed since, staged,
unstaged, untracked), its content before and after, Git's patch, and what was left out and why
(credentials and runtime files by default, `AGENTHUB_SNAPSHOT_EXCLUDE` for your own patterns, oversized and binary files, symbolic links). The base is
recorded for every workspace when its role gets its first instruction (the worktree's planned commit,
an explicit `workspace.base`, or HEAD at that moment; pre-existing changes are listed apart). The
review prompt names the snapshot; in an MCP run the reviewer reads it with `agenthub_snapshot_get`.
When the review completes, the workspace is compared with the snapshot: files that still differ
pause the run with **Files changed during review** and the paths; a workspace that cannot be read
pauses it with **Could not check for file changes**. The review and its snapshot are kept as
submitted; **Accept** (with an optional note) continues with the review as it stands, **Re-review**
takes a new snapshot under the step's round limit. A snapshot never changes afterwards: a later
commit, edit or worktree removal cannot touch what the review was given. `docs/api.md` (Review
evidence) has the contract, the limits and the default exclusions.

**Review workspace.** At a review pause the run page shows the findings beside the code they
are about, from the reviewed snapshot by default (the live working tree is a separate, explicit
view with its own Refresh): a file rail (tree or list, filter, status and line counts, viewed
marks), unified or side-by-side diffs with syntax colouring, whitespace folding and expandable
context, patches loaded per file as you scroll, findings pinned to their lines with next/previous
navigation and severity filters, and keyboard shortcuts (`?` lists them). What you type there —
summary, note, keep/drop decisions and edits, viewed files — is saved on the hub as you go, so a
reload or a second tab finds it, and two tabs editing the same review get a conflict to resolve
instead of overwriting each other. Finished reviews reopen on their snapshot from the Artifacts
section, after later commits and even after the worktree is gone. `docs/api.md` (Review workspace).

## Using it

1. Start a Codex session and a Claude session (any way you like: the Claude desktop app, `claude`,
   `codex`, or a local thread in the ChatGPT app).
   Both appear in the UI with status.
2. In **Flows**, pick a flow (e.g. *Implement → review loop*). Each role defaults to a **fresh
   session** (Claude Code CLI / Codex CLI, alternating, in the working directory you set); switch a
   role to **Existing session** to bind a live one instead. Fill the parameters (task, test
   command, max rounds) and start the run. With fresh roles the run shows *starting* until every
   launched session has registered; its log file, pid and resume command are under the role's
   *Launch details* on the run's **Roles** tab. The run page keeps a compact header (status, step,
   actions, each role's provider, model and state, and only alerts that need you), with tabs for
   Messages, Roles, Task (the hub's summary of the task and the whole original prompt),
   Parameters, History and Flow. The runs list folds away on its own (*Hide runs*), and each run
   in it expands to its agents.
   **Messages** marks final assistant replies and offers **Latest reply** to jump past folded
   tools. Intermediate commentary and thinking stay in **Transcript**. Flow prompts, handoffs
   and completion instructions show their step, recipient and delivery state, with expandable
   two-line originals. Coordinator messages and launcher startup prompts are separate; other
   hook prompts use a neutral label because hooks do not identify their author. Summary provenance and technical details are behind keyboard-accessible
   help buttons, with full originals available beneath the summaries.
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
| `AGENTHUB_HOME` | `~/.agenthub` | `state.db` (SQLite state and archive), hook scripts, spawned/launched-session logs, user flows |
| `AGENTHUB_LAUNCH_TIMEOUT_SECONDS` | `120` | a session launched for a flow role must send its first hook within this, or the run fails and its processes are stopped |
| `AGENTHUB_ASSISTED_LAUNCH_TIMEOUT_SECONDS` | `900` | the same for runs with a desktop (assisted) role, where a person has to open the link and press Send |
| `AGENTHUB_AGENT_RECONCILE_SECONDS` | `5` | agents: how often exited attempts are settled, stale reservations superseded and agents with pending deliveries resumed |
| `AGENTHUB_AGENT_RESUME_ATTEMPTS` | `3` | agents: resumes of a session per set of pending deliveries before the owner is alerted |
| `AGENTHUB_AGENT_RESUME_BACKOFF_SECONDS` | `60` | agents: wait between resumes of one agent, doubled per attempt |
| `AGENTHUB_TOKEN` | *(none)* | if set, hooks/UI must send `Authorization: Bearer` (`AGENTHUB_TOKEN` env for the hooks, `?token=` for the UI) |
| `AGENTHUB_HOLD_SECONDS` | `3300` | max time a held Stop hook is kept open (hook `timeout` is 3600) |
| `AGENTHUB_HOLD_ALERT_MINUTES` | `20` | alert when a run has waited this long for one session |
| `AGENTHUB_STALE_MINUTES` | `180` | Codex/simulated sessions with no events for this long are marked ended (never while in a run) |
| `AGENTHUB_CODEX_DISCOVER_DAYS` | `3` | Codex discovery: all unarchived threads in Codex's thread catalog, plus rollouts modified this many days back as the fallback (`0` disables both) |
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
`/hook/{claude,codex}`, `/api/state`, `/api/sessions/:id` (+ `/messages`, `/transcript`, `/send`,
`/release`, `/summarize`), `/api/messages/:id`, `/api/flows`, `/api/runs` (+ `/messages`,
`/transcript`, `/task-summary`, `/title`, `/stop`, `/advance`, `/swap`, `/retry-checks`, `/message`), `/api/launch/providers`,
`/api/repos` (+ `/worktrees`), `/api/spawn`, `/api/llm/ask`, `/api/digest/refresh`,
`/api/alerts/:id/ack`, `/mailbox/:id`, `/events`.

Session ids are `claude:<session_id>` and `codex:<thread_id>` — the ids the tools themselves use
(`claude --resume <id>`, `codex resume <id>`).

## Layout

```
server/core/          the hub without flows or a browser (docs/refactor-plan-module-boundaries.md has the module rules)
  hub.mjs             HTTP server, hook handling, delivery ladder, holds, SSE, registry sync, repos, alerts; wires every module
  db.mjs              SQLite state + archive (node:sqlite), migrations, one-time state.json import
  identity.mjs        MCP identity: client credential, enrollment tokens, handles for flow roles and for agents' attempts, probes
  delegation.mjs      cross-runtime delegation: agents, tasks, attempts, deliveries; spawn, messages, acknowledgement, hub-owned resume
  delivery.mjs        oversized payloads become an archive reference (agenthub instruction read reads them back)
  board.mjs           boards: the shared learnings board and private run/tree boards; stamped posts, cursors, supersession, retraction
  usage.mjs           durable provider usage per session and run; attention.mjs: which alerts a state change resolves
server/transport/     what the hub knows about each agent runtime (Claude Code, Codex)
  launch.mjs          fresh or resumed CLI sessions: providers, command lines, sandbox policy, process cleanup
  adapters.mjs        Claude registry, Codex catalog and names, codex queue, Codex App Server naming, inline hook config, spawn
  transcript.mjs      on-disk transcript readers (Claude jsonl, Codex rollout) and the run transcript cache
  models.mjs          session models from transcripts; local launch model choices
server/flows/         runbooks
  engine.mjs          steps, checks, routing, holds, launched roles, step executions, gates
  schema.mjs, artifacts.mjs, checks.mjs, comparisons.mjs   structured artifacts, check state, parallel alternatives
  evidence/           review evidence: workspace snapshots, blobs, review context, the owner's review drafts
server/brain/         LLM-assisted features, all off without a model
  brain.mjs           turn evaluation, session summaries, digest, llm checks/routing, ask, topics
  llm.mjs             pi-ai model registry (OAuth plan providers + API keys)
  summaries.mjs, task-summaries.mjs, run-titles.mjs   hub summaries of messages and tasks; run titles
server/integrations/  other programs' files and commands
  git.mjs             repos, worktrees, status, PRs, create/remove worktree
mcp/agenthub-mcp.mjs  the stdio MCP bridge the clients start (dependency-free; installed under ~/.agenthub/mcp)
cli/agenthub.mjs      the agenthub command: start, mcp install/status/doctor/uninstall/serve, artifact publish
cli/mcp-install.mjs   client adapters (codex TOML, claude mcp, claude desktop JSON), manifest, status, doctor
flows/*.json          built-in flow definitions
flows/blueprints/*.md format guides injected into prompts ({{blueprint.plan}} …; *.mcp.md for MCP runs)
hooks/hook-client.mjs the command hook both tools run (stdin → hub → stdout)
hooks/mailbox.mjs     Claude asyncRewake poller (wakes an idle session)
ui/index.html         the web UI
install.mjs           hook installer / uninstaller
test/sim/sim-run.mjs  simulated two-session implement→review run against a running hub
test/sim/sim-main-vs-codex.mjs  simulated implementer paired with a REAL Codex reviewer (see docs/findings.md)
test/brain/llm-smoke.mjs  one LLM call through pi-ai; test/brain/llm-probe-models.mjs lists which plan models answer
docs/findings.md      what was researched, what works, what does not
docs/todo.md          open items, most useful first (re-checked 2026-10-24)
docs/implementation-plan-artifacts-review-usage.md  proposed MCP, review, usage, check-history and run-title changes
```

The [implementation plan](docs/implementation-plan-artifacts-review-usage.md)
defines the proposed contracts, delivery sequence and acceptance tests for MCP
artifact handoffs, the review workspace, token accounting, check history and
automatically generated, editable run titles.

## Tests

```bash
npm test                                   # backend + UI: isolated hubs exercised through the hook endpoints
                                           # (lifecycle, every delivery path, holds, flows, repos, transcripts,
                                           # registry, SSE, auth, restart, migration, mute, dedup, hook client,
                                           # mailbox poller, installer, SQLite import/archive/transcript cache,
                                           # launched roles via test/fake-agent.mjs, agents: delegation, deliveries,
                                           # hub-owned resume across crashes) and Chromium-driven UI checks on the mock
npm run test:backend                       # without the browser
npm run test:ui                            # browser only (needs playwright-core's cached Chromium; skipped otherwise)
node server/core/hub.mjs &                      # then, against a running hub:
SIM_CWD=/path/to/a/git/repo node test/sim/sim-run.mjs      # simulated implement→review run (real shell check)
SIM_CWD=/path/to/a/git/repo node test/sim/sim-smart.mjs    # LLM check + LLM routing (needs the LLM enabled)
SIM_CWD=/path/to/a/git/repo node test/sim/sim-pingpong.mjs # ping-pong flow
```
