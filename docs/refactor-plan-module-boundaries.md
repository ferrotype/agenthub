# Refactor plan: module boundaries for the hub

Status: proposal by Claude (Fable 5.1), 2026-10-31, written against `main` at d59a8ce (the merge of
PR 21). It changes no code. It proposes conceptual modules, the dependency rules between them and
the order of the work; it does not propose npm packages or a repository split.

## 1. The code today, in real terms

AgentHub is one Node process, `server/hub.mjs`, listening on loopback HTTP. Everything else talks to
it over that socket:

- the browser UI (`ui/`) with JSON calls and a server-sent events stream,
- the `agenthub` command (`cli/`), which installs hooks and the MCP bridge and checks them,
- the agent sessions: Claude Code and Codex run our hook scripts (`hooks/`), which POST every hook
  event to `/hook/<runtime>` and print the hub's answer back; a session that wants the hub's tools
  starts the MCP bridge (`mcp/agenthub-mcp.mjs`), which forwards each tool call to `/api/*`.

Inside the process there are, by responsibility:

| Responsibility | Where it is today | Lines |
| --- | --- | --- |
| HTTP server, auth, routing, static UI, SSE | `server/hub.mjs` (one `createServer` callback of 451 lines) | ~550 |
| Live sessions, messages window and archive, alerts, debounced persist, state view | `server/hub.mjs` class `Hub`, `server/db.mjs`, `server/attention.mjs` | ~1,000 |
| Delivering text into a session: held Stop hook, mailbox long-poll, `codex queue`, outbox at the next hook | `Hub.deliver`, `takeOutbox`, `waitForHold`, `handleHook`, `server/delivery.mjs`, `hooks/mailbox.mjs` | ~250 |
| Knowing the two runtimes: argv to launch or resume a CLI, inline hook config, registry and catalog files, transcript formats, model detection, pid and env conventions | `server/launch.mjs`, `server/adapters.mjs`, `server/transcript.mjs`, `server/models.mjs`, `server/usage.mjs`, `hooks/hook-client.mjs`, plus runtime branches inside `hub.mjs` (11), `agents.mjs` (12) | ~1,400 |
| Flow engine: steps, routing, checks, gates, launched roles, step executions | `server/flows.mjs` | 2,071 |
| Structured artifacts and review evidence | `server/schema.mjs`, `artifacts.mjs`, `checks.mjs`, `snapshots.mjs`, `blobs.mjs`, `review-context.mjs`, `review-drafts.mjs`, `comparisons.mjs` | ~1,200 |
| Delegation between runtimes and the identity model (tokens, handles) | `server/agents.mjs`, `server/mcp.mjs`, `mcp/agenthub-mcp.mjs` | ~1,600 |
| LLM-assisted features: turn evaluation, rolling summaries, digest, `llm` checks and routing, question answering, topics, run titles, task and message summaries | `server/brain.mjs`, `llm.mjs`, `summaries.mjs`, `task-summaries.mjs`, `run-titles.mjs` | ~1,000 |
| Git: repos, worktrees, status, PRs through `gh` | `server/git.mjs` | 516 |
| Installers and audits of the agents' own configuration | `install.mjs`, `cli/mcp-install.mjs`, `cli/headless-grants.mjs` | ~870 |
| Browser app | `ui/` | ~8,000 |

Two facts matter more than the sizes:

1. **The static import graph is shallow and misleading.** Only `hub.mjs` imports much. Every other
   module receives the `hub` object in its constructor and reaches whatever it needs through it:
   `flows.mjs` touches hub members 173 times (19 distinct members), `agents.mjs` 56, `brain.mjs`
   36. So the real dependency graph is "everything depends on the whole hub", and nothing can be
   loaded, tested or reasoned about alone. This is what has to change; moving files is secondary.
2. **Runtime knowledge is smeared.** `=== 'codex'` / `=== 'claude'` branches live in eight files.
   `adapters.mjs` mixes Claude registry reading, Codex catalog reading, the Codex queue, the Codex
   App Server client, inline hook configuration and process spawning in one file. Adding a third
   runtime today means touching the hub, the launcher, the delegation code and the transcript reader.

Also: three server files import from `ui/lib/` (`task.js`, `constants.js`), so the server cannot
start without the UI tree.

## 2. Target: six conceptual modules

Conceptual means: a folder, a documented public surface, and an enforced list of allowed imports.
No packaging. The folders below are proposed names under `server/` unless stated.

### transport (`server/transport/`)

What it is: everything that knows how a particular agent runtime behaves. Two implementations,
`claude` and `codex`, behind one interface; the hub never asks "is this codex?" outside this module.

Public interface, one object per runtime, registered in `transport/index.mjs`:

| Member | Today | Purpose |
| --- | --- | --- |
| `hookEvent(input)` | `handleHook` and `upsert` in `hub.mjs` | Normalize a posted hook: event name casing, session id, cwd, pid (`CLAUDE_PID` or `PPID`), launch id, transcript path, model |
| `launchArgs(spec, opts)` / `resumeArgs(...)` | `launchCommand` in `launch.mjs` | argv and env for a fresh or resumed CLI session, including inline hooks and the label |
| `hookConfig(hookClient, mailbox)` | `inlineHooks` in `adapters.mjs` | The hook settings the runtime accepts |
| `listSessions()` | `syncRegistry`, `syncCodexThreads`, `readClaudeRegistry`, `readCodexCatalog` | Sessions the runtime knows about that never sent a hook |
| `push(session, text)` | the `codexQueue` leg of `Hub.deliver` | A runtime-specific way to inject text into an idle session, or `null` if none |
| `label(session, name)` | `codexSetThreadName`, `--name` | Name the session on the runtime's side |
| `transcript(file)` and `usage(file)` | `transcript.mjs`, `models.mjs`, `usage.mjs` | Parse the on-disk log: entries, model, token usage |
| `alive(pid)` | `alive`, `commandOf` in `launch.mjs` | Liveness with the pid-reuse guard |
| `trusts(cwd)` | `claudeTrusts` | Whether a background session may start there |

Also in transport: `hooks/hook-client.mjs` and `hooks/mailbox.mjs` (the runtime-side half of the
protocol; they stay in `hooks/` because the installer copies them, but they belong to this module).
`delivery.mjs` and `read-instruction.mjs` (how an oversized payload is referenced and read back) are
part of the ladder and stay in core.

Transport imports nothing from the rest of the server. It does not know sessions as the hub keeps
them, runs, flows or the database. The runtime-agnostic ladder (outbox, holds, mailbox registry)
is core; transport only supplies the runtime-specific legs.

### core (`server/core/`)

What it is: the hub without flows and without the browser: sessions, messages, alerts, the
delivery ladder, the store, the HTTP server, the hook and mailbox endpoints, identity, the MCP
tools and delegation. It is what the user called "agenthub core api/server + mcp". It must start
and be useful with no flow definitions loaded and no `ui/` folder present.

Pieces, each its own file:

| File | From | Holds |
| --- | --- | --- |
| `core/hub.mjs` | the end of today's `hub.mjs` | Composition root only: construct the pieces, wire them, start the server and the intervals (target under 150 lines) |
| `core/sessions.mjs` | `Hub.upsert`, `enrich`, `setStatus`, `markHelper`, `observeModel(s)`, `codexTitle`, `applyCodexIndexName`, registry sync loops | The live session registry; asks transport for everything runtime-specific |
| `core/messages.mjs` | `addMessage`, `noteMessage`, `drainArchive`, `persistNow`, `flush`, `save` | The message window, the archive queue and the debounced persist |
| `core/alerts.mjs` | `alert`, `resolveAlerts`, `reconcileAttentionAlerts`, `attention.mjs` | Alerts |
| `core/delivery.mjs` | `deliver`, `takeOutbox`, `pruneSettledOutbox`, `flushOutbox`, `waitForHold`, `releaseHold`, `expectCompletionReply`, `noteHandoff` | The ladder: hold, mailbox, runtime push, outbox |
| `core/hooks.mjs` | `handleHook` | The hook endpoint: dedup, status, the switch per event; emits events the other modules subscribe to (`sessionStart`, `prompt`, `turnEnd`, `sessionEnd`) instead of calling `flows` and `agents` directly |
| `core/http.mjs` | `createServer` callback, `authKind`, `CLIENT_PATHS`, `crossSite`, `serveStatic`, `send`, `json` | The server; routes are registered by each module (`router.get(path, handler)`), the client credential's path list is assembled from what the modules declare |
| `core/events.mjs` | `emit`, the SSE set | Internal event bus and the SSE fan-out |
| `core/db.mjs` | `db.mjs` | SQLite, migrations, archive reads |
| `core/identity.mjs` | `mcp.mjs` | Credential, enrollment tokens, handles, probes |
| `core/delegation.mjs` | `agents.mjs` | Agents, tasks, attempts, deliveries, reconcile |
| `mcp/agenthub-mcp.mjs` | unchanged | The bridge; its tool table is the published surface of core and flows |

Core imports transport. It exposes one object to the modules above it, `Core`, with exactly the
members they use today: `sessions`, `deliver`, `releaseHold`, `holds`, `mailboxes`, `db`,
`alert`, `resolveAlerts`, `emit`, `on`, `log`, `save`, `addMessage`, `noteMessage`, and the
identity object. Writing that list down is the point: today it is implicit and 19 members wide for
flows alone.

Why delegation is core and not a module beside flows: it is identity plus delivery plus launch,
it has no steps or routing, and the MCP tools it adds are what a session reaches without any
flow. Moving it beside flows is possible later; nothing below depends on the choice.

### flows (`server/flows/`)

What it is: runbooks. The engine, step executions, checks, gates, launched roles, structured
artifacts, review evidence, parallel comparisons. It uses core through the `Core` interface and
the LLM through a two-method `Assist` interface (`check(prompt)`, `route(question, options, ctx)`).
It never imports transport (launching a role goes through core's delegation of the launcher, see
step 4), never imports `ui/`, and registers its routes (`/api/flows`, `/api/runs/*`,
`/api/artifacts/*`, `/api/snapshots/*`) on core's router.

Files: `flows/engine.mjs` (today's `flows.mjs`, later split along its own section comments:
templating and validation, launched roles, MCP handoffs, step executions, human gate, checks and
routing, owner actions), `flows/schema.mjs`, `flows/artifacts.mjs`, `flows/checks.mjs`,
`flows/evidence/{snapshots,blobs,review-context,review-drafts}.mjs`, `flows/comparisons.mjs`,
`flows/routes.mjs`, and the definitions `flows/*.json`, `flows/blueprints`, `flows/schemas`
(unchanged location).

"Flows work independently of the client app" is true today for the HTTP API and false for the
code: the engine is constructed by the hub and cannot be exercised without it. The exit condition
for this module is an engine test that runs a flow against a fake `Core` object and a fake
`Assist`, with no HTTP server.

### brain (`server/brain/`)

What it is: every feature that needs a model and degrades to "off" without one. `llm.mjs`
(pi-ai access, provider selection), `brain.mjs` (turn evaluation, session summaries, digest, `llm`
checks and routing, question answering, topics), `summaries.mjs`, `task-summaries.mjs`,
`run-titles.mjs`. It provides `Assist` to flows and subscribes to core events (`turnEnd`,
`archived`, `runStarted`) instead of being called by the hub and the engine. It reads core's
sessions and runs and writes its results through core (`db`, `save`), never into a module's
private state. Routes: `/api/llm*`, `/api/digest/*`, `/api/topics/*`, the summary and title
endpoints.

### integrations (`server/integrations/`)

What it is: other programs' files and commands that are not an agent session: `git.mjs` (repos,
worktrees, `gh`), the Codex App Server client (today in `adapters.mjs`; it is the one call
transport makes through it, so it may also live in transport, decision below), and the installers:
`install.mjs` (hooks into the runtimes' settings), `cli/mcp-install.mjs` and
`cli/headless-grants.mjs`. These import nothing from core; core and flows import them.

### app (`ui/` and `server/app/`)

What it is: the browser application and the view models it consumes. `ui/` stays where it is and
keeps talking HTTP and SSE only. `server/app/presenters.mjs` takes `publicSession`, `publicRun`,
`stateView`, `executionView`, `evidenceView` and the agents' `publicAgent`: the shape the UI reads
is one module's business, not spread over four. Pure helpers both sides need (`ui/lib/task.js`,
`ui/lib/constants.js`) move to `shared/` with a path both can import; the server then imports
nothing from `ui/`.

`cli/` stays a thin client of core's API, as it is.

### Dependency rules

Allowed imports, by module (anything not listed is forbidden and the test in step 1 fails):

| Module | May import |
| --- | --- |
| transport | Node built-ins, `shared/` |
| integrations | Node built-ins, `shared/` |
| core | transport, integrations, `shared/` |
| flows | core (the `Core` interface and its router), integrations (git), `shared/`; brain only as the `Assist` interface passed in |
| brain | core (read model, `db`, events), `shared/` |
| app (server side) | core, flows, brain read models; `ui/` imports nothing server-side |
| cli, mcp | nothing server-side at runtime (HTTP only); `cli/mcp-install.mjs` imports integrations |

The runtime constructor order follows: transport and integrations have no dependencies; core is
built on them; flows, brain and app plug into core; `core/hub.mjs` wires it all.

## 3. Plan

Each step is one pull request, behaviour-preserving, with `npm test` green before and after.
Steps 1 to 3 are pure moves and extractions; the risk is in step 4 (the hub object) and step 5
(the hook pipeline), so they come after the boundaries exist and are enforced.

| Step | Work | Exit condition |
| --- | --- | --- |
| 1. Boundaries exist and are enforced | Create the folders; move files without editing them beyond import paths and the few `__dirname`-relative paths: `transport/` (launch, adapters, transcript, models), `integrations/` (git), `brain/` (llm, brain, summaries, task-summaries, run-titles), `flows/` (flows as engine, schema, artifacts, checks, comparisons, `evidence/`), `core/` (hub, db, mcp as identity, agents as delegation, attention, usage, delivery, read-instruction). Add `test/boundaries.test.mjs`: it parses every `import` under `server/`, `cli/`, `mcp/`, `hooks/`, `ui/`, fails on an edge outside the table above and on a relative import that resolves to nothing, and lists the known violations by name so each later step deletes the lines it fixes. The tests move into the same groups under `test/` (`core`, `transport`, `flows`, `brain`, `ui`, `cli`, and `sim/` for the simulations against a running hub), with `helpers.mjs`, `fake-agent.mjs` and `check-helpers.mjs` shared at `test/`; every test that drives a browser lives in `test/ui/`, so `npm run test:backend` needs no Chrome. `server/hub.mjs` stays as a one-import compatibility entry point, because services start the hub by that path | Suite green; the known violations are exactly: brain→`ui/lib` (three files), brain→transport (`brain.mjs` reads transcripts directly), flows→transport (`engine.mjs` imports `launch.mjs`), flows→brain (`engine.mjs` imports `run-titles.mjs`); `core/hub.mjs` is exempt as the composition root until step 8 |
| 2. One transport interface | Split `adapters.mjs` into `transport/claude.mjs`, `transport/codex.mjs`, `transport/index.mjs`; move the runtime branches of `hub.mjs` (`upsert`'s env parsing, the queue leg of `deliver`, both sync loops, `applyRolloutMeta`, `codexTitle`), `launch.mjs` (argv), `agents.mjs` (pid env, resume id, label, log parsing) and `usage.mjs` behind the interface in section 2. A fake runtime for tests (`test/fake-agent.mjs` already plays the CLI side) | `grep "=== 'codex'" server/core server/flows` finds nothing; the launch, agents and mcp tests pass unchanged |
| 3. Core in pieces | Split `hub.mjs` along its section comments into the files of section 2; `core/http.mjs` gets a router and each module registers its routes; `CLIENT_PATHS` is built from registrations. The `Hub` class remains for one release as a facade that exposes the same members (so steps 4 and 5 can proceed one module at a time) | No file in `server/` over 900 lines; the facade's member list is written down and tested |
| 4. Flows against an interface | `FlowEngine` takes `{ core, assist, launcher }` instead of `hub`; every `this.hub.X` becomes `this.core.X` or `this.assist.X`; the engine's routes move to `flows/routes.mjs`; a new `test/flow-engine.test.mjs` drives `ping-pong` and `implement-review` through a fake core (in-memory sessions, a recording `deliver`) with no HTTP server. The same for `comparisons.mjs`, `snapshots.mjs`, `run-titles.mjs`, `task-summaries.mjs`, `usage.mjs` | Flows import nothing from `core/hub.mjs`; the engine test runs in under a second |
| 5. Hooks as events | `core/hooks.mjs` emits `sessionStart`, `prompt`, `turnEnd`, `sessionEnd` with the normalized event; flows, delegation and brain subscribe (today `handleHook` calls `flows.claimLaunch`, `flows.onStop`, `flows.idleHold`, `agents.onHook`, `agents.idleHold`, `brain.onTurn` by name). The hold decision becomes a question the hook endpoint asks its subscribers (`holdFor(session)`) | `core/hooks.mjs` imports neither flows nor brain; the hook, restart and agents tests pass unchanged |
| 6. Brain behind `Assist` and events | Brain subscribes to core events; flows receive `assist` at construction; the three LLM writers read and write through `core`; turn evaluation reads transcript entries from core's archive instead of the transport reader; `/api/llm*`, digest, topics, summary and title routes move to `brain/routes.mjs`. Running the hub with `AGENTHUB_MODEL` unset must behave exactly as today (every feature off) | Flows have no import of brain; a test constructs the engine with `assist: null` |
| 7. App presenters | `publicSession`, `publicRun`, `stateView`, `executionView`, `evidenceView`, `publicAgent` move to `server/app/presenters.mjs`; `/api/state` and `/events` payloads are produced there and only there; `shared/` holds what the UI and the server both compute | The boundary test's allowlist is empty; the UI tests pass unchanged |
| 8. Remove the facade | Delete the `Hub` facade from step 3; `core/hub.mjs` is the composition root only; README's layout section and `docs/api.md` references updated | `server/core/hub.mjs` under 150 lines |

Sizes, roughly: step 1 is a day of moves and one new test; step 2 and step 3 a few days each;
step 4 and step 5 are the long ones (the engine's 173 hub references and the hook switch); steps
6 to 8 are short once 4 and 5 are in.

## 4. What does not change

The SQLite schema and its migrations, the HTTP API and its error codes (`docs/api.md`), the hook
protocol, the MCP tools, the flow definition format, the UI. The tests are the contract: the suite
as it stands (349 tests) must pass after every step without edits other than import paths and the
new tests listed above. Where a step needs a test changed for another reason, the step is wrong.

## 5. Decisions to take before step 1

- **Delegation's home.** Core (this proposal: it is identity plus delivery plus launch) or a module
  of its own beside flows. Core is the smaller change; a separate module reads better if delegation
  grows its own routing.
- **Review evidence's home.** Flows (this proposal: snapshots are taken when a step is entered) or
  core (the MCP tools read snapshots without a flow concept). The MCP read route can stay in core
  while the capture stays in flows, which is what the code does today.
- **The Codex App Server client.** Transport (it is the one way to name an `exec` thread) or
  integrations (it is a separate program). Transport, unless a second use appears.
- **`comparisons.mjs`.** It expands a flow into child runs: flows.
- **Where `usage.mjs` splits.** Parsing a runtime's transcript for token counts is transport; the
  durable aggregate and its `/api` surface are core.

## 6. Risks

- The `Hub` facade in step 3 is load-bearing until step 8; if steps 4 to 7 stall, the codebase has
  two ways to reach the same state. The boundary test's allowlist makes the stall visible.
- Hooks-as-events (step 5) changes ordering: today `handleHook` runs `claimLaunch` before the
  event switch and awaits it. The event bus has to be synchronous and ordered (flows before
  delegation before brain, as the current call order is) or the launched-role tests will flake.
- The debounced persist and the message archive queue are shared mutable state that several
  modules touch (`save`, `noteMessage`). Keeping them in `core/messages.mjs` with the same
  semantics is required; changing the persistence model is out of scope here.
- `flows.mjs` has its own internal coupling (2,071 lines, one class). Step 4 leaves it one file on
  purpose; splitting it along its sections is a follow-up with its own plan.
