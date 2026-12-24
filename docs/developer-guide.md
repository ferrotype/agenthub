# Developer guide

For people changing AgentHub itself. To use it, start with the [README](../README.md).

[Architecture](#architecture) · [Repository layout](#repository-layout) · [Run it safely](#run-it-safely) · [Tests](#tests) · [Storage](#storage) · [Web UI](#web-ui) · [Recipes](#recipes) · [Conventions](#conventions) · [Other documents](#other-documents)

## Architecture

One Node process listens on loopback HTTP. Everything else talks to it over that socket, except the read-only `agenthub instruction read`, which opens `state.db` directly.

![Clients talk to the hub over HTTP; inside the hub, flows and brain import core, and core imports transport and integrations](assets/architecture.svg)

| Module | Holds |
| --- | --- |
| `server/core` | Sessions, messages, alerts, delivery, HTTP routes, SQLite, MCP identity, delegation, collaboration between sessions, usage |
| `server/transport` | What the hub knows about each agent runtime: launching, registries, catalogs, transcripts, models |
| `server/flows` | The flow engine, checks, artifacts, comparisons, review evidence |
| `server/brain` | Every LLM feature; all off without a model |
| `server/integrations` | Git and `gh` |
| `shared` | Code the CLI and the server both need |
| `ui` | The browser app. It uses HTTP and SSE only. |
| `cli` | The `agenthub` command and installers |
| `mcp` | The stdio bridge clients start. No dependencies. |
| `hooks` | The scripts agents run on each hook event. No dependencies. |

### Module rules

`test/boundaries.test.mjs` parses every relative import and fails on an edge outside this table. It also fails on an import that resolves to nothing.

| Module | May import, besides itself |
| --- | --- |
| `transport` | `shared` |
| `integrations` | `shared` |
| `core` | `transport`, `integrations`, `shared` |
| `flows` | `core`, `integrations`, `shared` |
| `brain` | `core`, `shared` |
| `ui` | `shared` |
| `cli` | `integrations`, `shared` |
| `mcp`, `hooks` | Nothing |

- `server/core/hub.mjs` is the composition root and is exempt.
- Known violations are listed by name in `KNOWN_VIOLATIONS`. Nothing may add one.
- `import()` of a value built at run time must be listed in `KNOWN_DYNAMIC_IMPORTS`.

### What happens when a session ends a turn

![The Stop hook reaches the hub; the message is archived, the execution completed, checks run, the route decided, gates applied, the next prompt delivered](assets/turn-end.svg)

| Stage | Where | Note |
| --- | --- | --- |
| Hook | `hooks/hook-client.mjs` | Posts stdin to `/hook/claude` or `/hook/codex`, prints the hub's answer. Never fails the agent. |
| Archive | `Hub.handleHook` in `server/core/hub.mjs` | Written before any clipping |
| Complete | `FlowEngine.onStop`, `completeExecution` | Exactly once; committed before effects |
| Effects | `FlowEngine.applyEffects` | Stages `pending`, `checked`, `routed`, `done`. A restart resumes at the last. |
| Deliver | `Hub.deliver` | The [delivery ladder](api.md#delivery-ladder) |

The Stop hook can stay open: the hub holds the HTTP response and answers with `{"decision":"block","reason":…}` when the next instruction is ready. Both tools treat that as the next prompt.

### Other important paths

| Concern | Where |
| --- | --- |
| Routes and auth | The `createServer` callback, `authKind` and `CLIENT_PATHS` in `server/core/hub.mjs` |
| Launching a CLI | `launchCommand`, `normalizeLaunch` in `server/transport/launch.mjs` |
| Inline hooks | `inlineHooks` in `server/transport/adapters.mjs` |
| Routing a turn | `FlowEngine.route` in `server/flows/engine.mjs` |
| Template rendering | `render`, `ctxFor` in `server/flows/engine.mjs` |
| Flow validation | `validateFlow` in `server/flows/engine.mjs` |
| Agent recovery | `Agents.reconcile` in `server/core/delegation.mjs` |
| Ticket enrollment and session proofs | `server/core/agent-bootstrap.mjs` |
| Where a conversation lives and how a message reaches it | `describe` in `server/core/reach.mjs`, published as `Hub.reach` |
| Finding a session by name | `SessionDiscovery` in `server/core/session-discovery.mjs` |
| Assignments between sessions | `SessionLinks` in `server/core/session-links.mjs`; refusals in `Hub.routeCheck` |
| MCP tool table | `TOOLS` in `mcp/agenthub-mcp.mjs` |

**Timers started at boot**

| Every | Work |
| --- | --- |
| 3 s | Usage collection and progress checks for parallel alternatives, cooperative work and specialist reviews |
| 5 s | Claude registry sync, model observation |
| 15 s | Summaries of long-running turns |
| 30 s | Codex discovery, repository refresh |
| 60 s | Stall checks |
| 10 min | Expired probes removed |

Agent reconcile and the reconcile of [session deliveries](api.md#handover) run every `AGENTHUB_AGENT_RECONCILE_SECONDS`.

## Repository layout

```text
server/
  core/
    hub.mjs              composition root, HTTP server, hooks, delivery, holds, SSE, registry sync
    db.mjs               SQLite state and archive, migrations
    identity.mjs         client credential, enrollment tokens, handles, probes
    agent-bootstrap.mjs  hook-ticket coordinator enrollment, session proofs
    delegation.mjs       agents, tasks, attempts, deliveries, recovery
    delivery.mjs         oversized payloads become archive references
    instructions.mjs     scoped, paged reads of archived instructions
    read-instruction.mjs standalone reader entry for commands already issued
    turn-outcome.mjs     classify missing MCP verification from hooks, transcripts and launch output
    native-children.mjs  provider child ownership, lifecycle and transcript discovery
    usage.mjs            durable provider usage per session and run
    usage-prices.mjs     published fallback rates for usage estimates
    worker-tree.mjs      a session's native workers as a tree, each with direct and combined usage
    session-comparisons.mjs read-only comparisons of existing sessions: markers, windows, direct usage
    reach.mjs            where a conversation lives and how the next message reaches it; pure
    session-discovery.mjs find an existing session by name or id, resolve an assignment's target
    session-links.mjs    assignments between two existing sessions and the deliveries under them
    handoff.mjs          a session delivery given to a hook or a listener: delivered once that handoff is complete, else it waits again
    checkout.mjs         the folder and the code a request between sessions names, checked on disk; reads only
    board.mjs            shared learnings, private tasks, ratings and contextual Git freshness
    board-tasks.mjs      atomic typed claims and lifecycle cleanup
    board-freshness.mjs  vote rules, checkout discovery and bounded Git checks
    board-common.mjs     what the board modules share: the API error shape, open run states, path overlap
    attention.mjs        which alerts a state change resolves
  transport/
    launch.mjs           providers, command lines, sandbox policy, process cleanup
    adapters.mjs         Claude registry, Codex catalog, codex queue, inline hooks, spawn
    transcript.mjs       transcript readers and the run transcript cache
    models.mjs           session models, local launch model choices
  flows/
    engine.mjs           steps, checks, routing, gates, launched roles, executions
    git-handoff.mjs      validate and describe the branch passed between roles
    schema.mjs           artifact validation and rendering
    artifacts.mjs        immutable revisions
    checks.mjs           check state, shared with the UI's mock
    comparisons.mjs      parallel alternatives
    specialists.mjs      parallel reviews of one commit and the shared decision
    collaborations.mjs   cooperative task plans, worker rounds and final integration
    evidence/
      git-context.mjs    committed review source
      review-context.mjs live source and diff readers
      review-drafts.mjs  the owner's review drafts
  brain/
    llm.mjs              pi-ai model registry
    brain.mjs            turn evaluation, summaries, digest, llm checks and routes, ask, topics
    summaries.mjs        hub summaries of messages
    task-summaries.mjs   hub summaries of tasks
    run-titles.mjs       run titles
  integrations/
    legacy-git.mjs       preserve legacy Git references before source cleanup
    git.mjs              repos, worktrees, status, PRs
shared/
  instruction-reader.mjs read-only archive reader
  node24.sh              Node 24 selection for the launchers
cli/
  agenthub.mjs           the agenthub command
  agenthub-nvm.sh        stable launcher
  mcp-install.mjs        client adapters, manifest, status, doctor
  headless-grants.mjs    read-only tool grant audit
  artifact.mjs           artifact publish from a file
  cleanup-source-snapshots.mjs preview or purge legacy source copies
  instruction.mjs        instruction read
mcp/
  agenthub-mcp.mjs       stdio MCP bridge, copied to <AGENTHUB_HOME>/mcp
hooks/
  hook-client.mjs        the command hook both tools run
  mailbox.mjs            Claude asyncRewake poller
install.mjs              hook installer and uninstaller
flows/
  *.json                 built-in flows
  schemas/               plan.v1, review.v1, design.v1, collaboration-plan.v1
  blueprints/            format guides injected into prompts; *.mcp.md for MCP runs
ui/
  index.html, app.js     shell, routing, keyboard
  styles.css             shared styles
  worker-tree.css        styles for native workers
  session-compare.css    styles for comparing existing sessions
  specialist-review.css  styles for the specialist review gate
  collaborations.css     styles for collaborations between sessions
  lib/                   state store, API, markdown, DOM morphing, diffs, highlighting
  views/                 one module per view, plus dialogs and the review workspace
  mock/server.mjs        mock API for UI work
  mock/worker-tree.mjs   a mock worker tree, built with the hub's own tree builder
test/                    see Tests
experiments/agent-comm/  probes and raw results for runtime behaviour
docs/                    see Other documents
```

## Run it safely

> `install.mjs` has no `--help`: an unknown flag runs a full install, and only `--dry-run` writes nothing. `server/core/hub.mjs` uses the real `~/.agenthub` when `AGENTHUB_HOME` is unset. Point `HOME` and `AGENTHUB_HOME` at a temporary folder when you run them for development.

**A disposable hub**

```bash
export DEV_HOME="$(mktemp -d)"
HOME="$DEV_HOME" AGENTHUB_HOME="$DEV_HOME/hub" AGENTHUB_PORT=4790 node server/core/hub.mjs
```

**The UI without a hub.** The mock serves `ui/` over in-memory data, with simulated activity.

```bash
node ui/mock/server.mjs
```

| Flag | Meaning |
| --- | --- |
| `--port <n>` | Default 4780 |
| `--token <t>` | Require a bearer token |
| `--still` | No simulated activity |
| `--tick <ms>`, `--latency <ms>` | Pace and delay |
| `--proxy <url>` | Serve the UI, take the API from a real hub (GET only) |
| `--proxy-write` | Also forward POST, PUT and DELETE |

**Keep track of what you create** (from `AGENTS.md`):

- Give each task its own temporary folder and `AGENTHUB_HOME`.
- Inventory paths, run and session ids, worktrees and processes, with a scoped cleanup command.
- Clean up when finished, within that inventory. Say when an operation only hides a record.
- Test migrations with disposable fixtures, inside transactions.

## Tests

```bash
npm test
```

| Command | Runs |
| --- | --- |
| `npm test` | Everything |
| `npm run test:backend` | Everything except `test/ui`, which also holds two tests that need no browser |
| `npm run test:ui` | All of `test/ui` |
| `node --test test/flows/gate.test.mjs` | One file |
| `npm run llm:smoke` | One real LLM call; verifies your model setup |

| Directory | Covers |
| --- | --- |
| `test/core` | Hub, hooks, persistence, MCP, agents, recovery, usage |
| `test/transport` | Discovery, launch, hook scripts |
| `test/flows` | Engine, checks, gates, artifacts, Git handoffs, comparisons |
| `test/brain` | Summaries, titles, gateway |
| `test/cli` | Installers, launcher, grant audit |
| `test/ui` | The browser through `playwright-core`, on the mock and on real hubs; also diff and highlighting units |
| `test/boundaries.test.mjs` | Module rules |

Most browser tests skip when `playwright-core` or its Chromium is unavailable. `test/ui/comparison-ui.test.mjs` and `test/ui/review-workspace.test.mjs` import `playwright-core` directly, and the second launches an installed Google Chrome.

**Collaboration end to end.** `test/core/named-sessions-acceptance.test.mjs` plays existing chats against a disposable hub
with what a real conversation has: the hook scripts, run as the provider runs them, and one stdio bridge. `claude`, `codex` and `gh`
on the hub's `PATH` are stubs that record their calls, so a CLI fallback fails the test that caused it. Tool and proof names are bound once, at the top of the file.

**Helpers**

| File | Purpose |
| --- | --- |
| `test/helpers.mjs` | `startHub`: an isolated hub with its own port, `HOME` and `AGENTHUB_HOME`. `makeRepo`: a throwaway Git repository. |
| `test/check-helpers.mjs` | A small implementer and reviewer flow, driven through hooks |
| `test/fake-agent.mjs` | Stands in for `claude -p` and `codex exec`, speaking the hook protocol |

**Test-only settings**

| Variable | Purpose |
| --- | --- |
| `AGENTHUB_TEST_LLM=<file.json>` | Canned replies instead of a model: `{ rules: [{ match, reply, error, delayMs }], default, log }` |

**Simulations against a running hub.** These drive sessions through the hook endpoints. Use a disposable hub and a throwaway repository, because they write files into `SIM_CWD`. Pass the hub's URL as the first argument.

| Command | Exercises |
| --- | --- |
| `SIM_CWD=<repo> node test/sim/sim-run.mjs <url>` | `implement-review`, with a real shell check |
| `SIM_CWD=<repo> node test/sim/sim-smart.mjs <url>` | An LLM check and LLM routing; needs a model |
| `SIM_CWD=<repo> node test/sim/sim-pingpong.mjs <url>` | `ping-pong` |
| `SIM_CWD=<repo> node test/sim/sim-hold.mjs <url>` | Leaves a live run for manual UI work |
| `HUB=<url> SIM_CWD=<repo> node test/sim/sim-main-vs-codex.mjs` | A simulated implementer with a real Codex reviewer. Start a Codex session in that folder first; it waits 120 s for one. |

## Storage

State lives in `<AGENTHUB_HOME>/state.db`, through `node:sqlite`, in WAL mode with `synchronous=NORMAL`. The schema version is in `PRAGMA user_version`, and migrations are numbered in `MIGRATIONS` in `server/core/db.mjs`. The current version is 16.

| Tables | Hold |
| --- | --- |
| `sessions` | One JSON row per session; `forgotten_at` on forget |
| `runs`, `run_sessions` | Runs, and which session held which role when. `flow_snapshot` is immutable by trigger. |
| `messages` | Append-only archive, full text |
| `transcript_entries`, `transcript_cursors` | Run transcript cache. Version 14 adds optional phase, label and prompt origin fields. A cursor tracks cancelled queue entries across restarts. Existing entries keep their original data. |
| `message_summaries` | Hub summaries; original rows never change |
| `step_executions` | Every visit of a step, with its receipt and effects |
| `artifact_revisions` | Immutable by trigger |
| `enrollments`, `role_handles`, `preflight_probes` | MCP identity; token and handle columns are hashed |
| `workspace_snapshots`, `blob_refs` | Legacy source rows, retained until explicit scoped cleanup |
| `review_drafts` | The owner's working copies |
| `usage_events`, `usage_cursors` | Usage ledger and read positions |
| `session_comparisons`, `session_comparison_members` | Saved reports, ordered session IDs and confirmed start and handoff markers. Deleting a report leaves the original sessions intact. |
| `agents`, `agent_tasks`, `agent_attempts`, `agent_deliveries` | Delegation |
| `session_assignments`, `session_deliveries` | [Collaboration](api.md#session-collaboration) between two existing sessions: each assignment by its two session ids, and every message under it with the time of each delivery state. No process id, handle or proof is stored, and nothing references sessions or messages. |
| `board_posts`, `board_post_repos` | Board posts, supersession links, typed task holders and immutable authoring commits |
| `board_votes`, `board_confirmations`, `board_repo_checks` | Ratings, confirmation history and disposable checkout-specific Git checks |
| `alerts`, `meta` | Alerts; repos, digest, message sequence, bootstrap state |

**Write rules**

| Data | When |
| --- | --- |
| Sessions, runs, alerts | One transaction per 250 ms debounced flush, and on shutdown. A failed flush is retried in full. |
| Archive rows | At once. A failed write waits in an uncapped queue, retried in order every 2 s. |
| A run and its bindings | Before `POST /api/runs` answers |
| Step effects | One transaction per stage, with the run. `done` and `dropped` also persist changed sessions. |
| Agents and deliveries | Their own transactions as they change, not through the flush |
| Assignments and session deliveries | Their own transactions too. An assignment and its first delivery commit together, and each delivery step applies once. |
| Boards | Transactional writes; claim release shares the agent-end or role-unbind transaction. Git checks never change global freshness. |

Flow definitions are not in the database. Built-ins are in `flows/*.json`, and user flows in `<AGENTHUB_HOME>/flows`.

**Older data the hub still accepts**

- `~/.agent-hub` moves to `~/.agenthub` at first start, leaving a symlink.
- A `state.json` is imported once, keyed by its SHA-256, and renamed to `state.json.imported-<time>.bak`. An invalid one stays in place and is reported.
- A database with a newer schema version is refused at startup.

## Web UI

- There is no build step: plain ES modules served from `ui/` with `no-store`.
- `ui/app.js` holds the shell, hash routing, event delegation and the render loop.
- Rendering morphs the DOM from state (`ui/lib/morph.js`); `ui/lib/html.js` escapes by default.
- Views return markup from state in `ui/lib/store.js`; actions are registered by `data-act`.
- Theme follows the system, with a saved override; `styles.css` defines both palettes.

**Live connection.** Tabs share one `/events` stream through a SharedWorker (`ui/lib/live-worker.js`), named after a SHA-256 of the token, because browsers allow about six HTTP/1.1 connections per host. Where SharedWorker, `crypto.subtle` or EventSource in workers is missing, each tab opens its own stream and releases it while hidden.

**Keep the mock in step.** `ui/mock/server.mjs` mirrors the API. Update it with any response the UI reads.

**Boards.** Writes emit no event or delivery. The Board view refreshes by explicit reads. Freshness uses the selected checkout and captured HEAD; unknown checks stay visible. Task claims belong to an agent or an exact run/role/session binding.

## Recipes

**Add an HTTP route**

1. Add it to the `createServer` callback in `server/core/hub.mjs`.
2. If the bridge needs it, add it to `CLIENT_PATHS`.
3. Mirror it in `ui/mock/server.mjs` if the UI uses it.
4. Document it in [api.md](api.md), including the endpoint index.

**Add an MCP tool**

1. Add it to `TOOLS` in `mcp/agenthub-mcp.mjs` and bump `BRIDGE_VERSION`.
2. Add its route to `CLIENT_PATHS`, or the bridge gets 403 `client_scope`.
3. Add its operation to `OPERATIONS` in `server/core/identity.mjs`. That list is advertised, not enforced.
4. If unattended workers need it, add it to `DELEGATION_TOOLS` in `cli/headless-grants.mjs`.
5. Document it in [mcp-tools.md](mcp-tools.md). Clients need `agenthub mcp install` again to get the new copy.

**Change the schema**

1. Append a migration to `MIGRATIONS` in `server/core/db.mjs`. Migrations run in a transaction.
2. Add an upgrade test. `test/core/delegation-usage-upgrade.test.mjs` builds older databases from `MIGRATION_SQL`.
3. List new tables under [Storage](#storage).

**Add a built-in flow**

1. Add `flows/<id>.json`. `validateFlow` checks it at load, and skips and logs it on failure.
2. For a new artifact kind, add a schema in `flows/schemas` and guides in `flows/blueprints`. Then update the `schema` enum of `agenthub_artifact_publish`, and the kind logic in `server/flows/schema.mjs` and `server/flows/artifacts.mjs`.
3. Add it to the flow tables in the [README](../README.md#run-a-flow) and [Running flows](running-flows.md#built-in-flows).

**Add a setting**

1. Read it with `env()` in `server/core/hub.mjs`, or `process.env` elsewhere.
2. Add it to [Configuration](configuration.md).

**Change the docs**

- `README.html` is generated from `README.md`. Rebuild it with `node docs/tools/build-readme-html.mjs`.
- `node docs/tools/check-docs.mjs` checks the README and the docs it links against the code: commands, paths, environment variables, routes, MCP tools, flows, error codes and links.
- Diagrams are hand-editable SVG in `docs/assets`. Each carries its own light and dark palette.

## Conventions

**Code**

- ES modules, `.mjs` on the server and `.js` in the UI. No build step, no transpiler.
- Few dependencies: `@earendil-works/pi-ai`, `@modelcontextprotocol/sdk`, `smol-toml`, `zod`. The bridge and hook scripts use none.
- Settings are `AGENTHUB_<NAME>`.
- API errors are `{ error, code?, … }`. New refusals get a stable, named `code`.
- Mutating agent-facing calls are idempotent: by `requestId` or key with a replayed receipt, or by being safe to repeat.
- Runtime behaviour belongs in `server/transport`. Avoid new branches on the agent's name elsewhere.

**Safety rules the code keeps**

- Sandboxes and approvals are never bypassed: `bypassPermissions` and `danger-full-access` are refused.
- The hub never removes or merges a run's worktrees.
- Token and handle columns are hashed. Connect receipts, `meta`, archived enrollment text and `client.token` hold secrets in clear, so treat the hub's home as sensitive.
- The client credential never enters a prompt.
- Peer text is data. It is wrapped and has no user authority.
- A conversation that lives in a desktop app or an IDE is never continued through a CLI, and no text the hub produces offers a terminal command for it.
- Collaboration between sessions starts no process and creates no session, run, agent, branch or worktree. A session proof is never stored.
- A hook must never break its agent: any hub error exits 0 with no output.

**Git** (from `AGENTS.md`)

- Never amend a pushed commit, force-push, or rewrite remote history unless that specific rewrite is requested.
- A request to update a pull request authorizes new commits and a normal push only.

## Other documents

| File | Status |
| --- | --- |
| [todo.md](todo.md) | Open items |
| [refactor-plan-module-boundaries.md](refactor-plan-module-boundaries.md) | The plan behind the module rules; not all of it is done |
| [launchd.md](launchd.md) | The stable launcher and launchd |

The other files under `docs/` that the README does not link are research, plans and results from past work. They are kept for reference, are not maintained, and may name old paths.
