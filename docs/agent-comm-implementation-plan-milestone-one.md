# Implementation plan: cross-runtime delegation, milestone one

Status: proposed implementation plan by Claude (Fable 5.1). This document changes no runtime
behaviour. Date: 2026-10-28.

## Implementation review corrections — 2026-10-29

The review of the first implementation changed these details. These corrections
supersede conflicting descriptions in the original plan below:

- A resume preserves the runtime session and its context, but **rotates the
  attempt credential**. Old handles and enrollment receipts cannot authenticate
  as the new attempt; the recovery prompt carries a fresh one-use enrollment.
- Task completion and its result delivery commit in one transaction. Transport
  dispatch happens afterward and can be retried from durable state.
- A resume reservation does not mark delivery injection. That marker follows a
  successful current launch receipt and means prompt submission; it does not
  prove stdin drain or model consumption.
- Cancellation is `dropped`, with `droppedAt`; only acknowledgement sets
  `consumedAt`. Migration 11 upgrades version-10 databases and distinguishes their
  recorded owner drops from actual acknowledgements.
- Managed hook identity is checked before session, hold, or outbox mutation,
  including `SessionEnd`. Stale attempts cannot end the current session.
- Task and recovery prompts use stdin. The launcher persists ownership before
  releasing prompt bytes and stops a child if that persistence fails. Ambiguous
  old reservations block for reconciliation rather than blindly starting a
  second worker; known processes must stop before a replacement starts.
- The implemented spawn API exposes `maxBudgetUsd` for Claude, but does not
  expose the proposal's `maxTurns` option. Unattended MCP calls also require
  suitable runtime tool permissions; installation alone does not grant them.

After PR #22 merged, usage retains migration 9; delegation and cancellation are migrations 10 and 11. The migration numbers in the original slices and dated experiment notes below describe the pre-merge branch.

The original slices remain a record of the proposal. Current API behavior is
documented in the Agents section of [the API reference](api.md).
The implementation review and measured acceptance results are recorded in
[Astra's dated notes](agent-comm-astra-milestone-one-results-2026-10-29.md).
The bounded continuation is tracked in
[the unattended setup and recovery notes](agent-comm-astra-follow-up-slices-2026-10-29.md).

It turns the six decisions of [the revised proposal](agent-comm-claude-proposal.md) into
production work on the hub. The behaviour it specifies was measured in Astra's two experiments
([first results](agent-comm-astra-experiment-results-2026-10-28.md),
[resume results](agent-comm-astra-resume-results-2026-10-28.md)) against a disposable service
under [experiments/agent-comm](../experiments/agent-comm/README.md). That service is the
reference for what is being ported; nothing in it is reused as code.

## Outcomes and scope

Milestone one delivers symmetric natural delegation through direct hub tools, both directions,
on the CLI launch path:

1. A coordinator session in Codex or Claude Code asks the hub for a worker in either runtime.
   The hub launches it with `claude -p` or `codex exec`, exactly as it launches flow roles today,
   and the request is idempotent by the coordinator's `requestId`.
2. Coordinator and worker exchange messages through hub tools while the task is open, and the
   worker finishes the task with an explicit completion that carries its result.
3. The result reaches the coordinator through the existing delivery ladder (held Stop hook,
   mailbox, Codex queue, outbox). A delivery has three states, `accepted`, `injected` and
   `consumed`, and only the coordinator's acknowledgement, naming the delivery id and the exact
   text, moves it to `consumed`.
4. The hub owns recovery. On boot and on a short reconcile interval, a coordinator with an
   unconsumed delivery, no live process and no held connection is resumed in its original session
   (`claude -p --resume <id>`, `codex exec resume <id>`) with the pending deliveries as the prompt.
   Redelivery is at least once before acknowledgement and idempotent after it.
5. Identity is per agent, runtime session, task and attempt. The credential a session uses is
   bound to its attempt: a tool call from a superseded attempt and a hook whose launch id does not
   match the attempt are refused.
6. Workers are labelled, not hidden: `agenthub:worker:<agentId>` through `claude --name` and
   Codex's `thread/name/set`, and the hub records owner, role, `delegatedBy` and the runtime
   session id. Native listings are not filtered.

Out of scope, by the proposal's decisions 3 and 6 and its parked list: controlling native
children (`SubagentStart`/`SubagentStop` stay observe-only events, as the hub already records
them), persistent transports (App Server, Agent SDK, ACP adapters), proxy agents, any writing of
Claude team files or Codex's state database, `CLAUDE_CODE_CHILD_SESSION=1`, and a dedicated
Agents view in the web UI. Milestone one adds API surface and makes workers show up in the
existing sessions list with their label; a UI slice follows once the API has been used.

### Starting point and dependencies

Everything below extends code that exists on `main` today. The experiments and these documents
are untracked; the plan PR contains documentation only.

| Area | Existing implementation | Gap for milestone one |
| --- | --- | --- |
| Identity | `RoleIdentity` in `server/mcp.mjs`: one-use enrollment token per role binding, hashed handles scoped to run, role and session, `connect`/`resolve`/`probe`; tables `enrollments`, `role_handles`, `preflight_probes` (migration 6) | Every handle presumes a flow run and a role binding; nothing represents an agent that is not a flow role, nor an attempt |
| Launch | `server/launch.mjs`: `normalizeLaunch`, `launchCommand` (hub-chosen Claude session id, `AGENTHUB_LAUNCH_ID` in the environment, inline hooks), `startProcess` (own process group, log file), `alive`, `commandOf`, `killGroup`; `FlowEngine.spawnLaunch` and `claimLaunch` bind the first hook | No resume command, no `--name`, no reservation before the process starts, no reconcile that adopts or stops what it finds |
| Delivery | `Hub.deliver` ladder: held Stop hook, mailbox, Codex queue, outbox at Stop or next prompt; `deliveryText` archives oversized payloads; `noteMessage` records `transport` and `deliveredAt` | "Delivered" means the hub handed the text to a transport. No consumption state, no acknowledgement, no redelivery policy |
| Recovery | `FlowEngine.recoverAfterRestart` fails runs that were still starting; `resumeExecutions` finishes effects of accepted turns; `hub.mjs` alerts the human to resume an unreachable session | Nothing resumes a session on the hub's own initiative |
| Hook client | `hooks/hook-client.mjs` retries a Stop only on `ECONNREFUSED`, three times; any other socket error exits without a decision | A held Stop whose socket is reset by a hub restart ends the coordinator's turn (first experiment) |
| Exactly-once effects | `completeExecution` keys completions by `requestId` and answers a retry with the recorded receipt (`priorCompletion`) | The same pattern is needed for spawn, send, complete and acknowledge |
| Bridge | `mcp/agenthub-mcp.mjs`: `TOOLS` table, `HubClient`, handle header `X-AgentHub-Session`; `CLIENT_PATHS` in `hub.mjs` limits the client credential | No agent tools; the client scope does not include an agents API |
| Tests | `test/helpers.mjs` (`startHub`), `test/fake-agent.mjs` behind wrapper scripts on `PATH` (`test/launch.test.mjs`), `test/mcp.test.mjs` (`hubWithCredential`), `test/hub-restart.test.mjs`, `test/scripts.test.mjs` (hook client) | The fake agent speaks neither `--resume` nor `exec resume`, has no `--name`, and cannot be told to die at a chosen point |

## 1. Agents, tasks, attempts and deliveries

### Model

Four records, each with its own id, so that a question about one never has to be answered from
another:

- **Agent.** `{ id, runtime: "claude" | "codex", role: "coordinator" | "worker", ownerId,
  delegatedBy, cwd, model, label, sessionId, createdAt, state }`. `ownerId` is the hub's owner
  (one owner in milestone one, the loopback user). `delegatedBy` is the coordinator's agent id
  for a worker, null for a coordinator. `sessionId` is the hub's session id (`claude:<uuid>` or
  `codex:<thread>`), filled when the first hook arrives. `state` is `reserved`, `launching`,
  `registered`, `idle`, `working`, `ended` or `failed`.
- **Task.** `{ id, workerId, coordinatorId, requestId, prompt, state, result, createdAt,
  completedAt }`. One task per worker in milestone one. `requestId` is the coordinator's idempotency
  key for the spawn. `state` is `open`, `completed` or `cancelled`.
- **Attempt.** `{ id, agentId, kind: "launch" | "resume", launchId, pid, logFile, command,
  startedAt, registeredAt, exitedAt, exit, state }`. Each process the hub starts for an agent is
  an attempt; the credential and the launch id belong to it. `state` is `reserved`, `launching`,
  `registered`, `exited` or `superseded`.
- **Delivery.** `{ id, toAgentId, fromAgentId, taskId, kind: "message" | "result", text,
  acceptedAt, injectedAt, consumedAt, attempts: [{ attemptId, at, transport }], messageId }`.
  `messageId` is the archived hub message the delivery was handed over as, so the transcript and
  the archive stay the single source for the text.

An agent's session is an ordinary hub session. The session record gains `agentId`, and
`claimLaunch`'s sibling for agents sets `name` to the label the way `claimLaunch` names a flow
role today, so the sessions list shows the worker without a new view.

### Identity (decision 2)

`RoleIdentity` is renamed in place to a general `Identity` with two principal kinds, keeping the
flow-role behaviour byte for byte:

- A **role principal** is what `resolve` returns today: `{ runId, role, sessionId, generation,
  run }`.
- An **agent principal** is `{ agentId, attemptId, taskId, sessionId, agent }`.

Both are issued the same way. `issue` creates a one-use enrollment token; for an agent the
enrollment row carries `agent_id` and `attempt_id` instead of `run_id` and `role`. `connect`
exchanges it for a handle in one transaction, replays by `requestId`, and refuses a token whose
attempt is no longer the agent's current attempt (`409 attempt_superseded`). `resolve` checks the
handle's attempt is current on every call; a handle from a superseded attempt answers `403
attempt_superseded` and the bridge drops its cached principal, as it does for `role_reassigned`
today.

An agent handle needs no preflight probe. The probe exists to release a flow step's first
instruction; an agent's first instruction is its startup prompt, and its first successful tool
call is the proof that the connection works.

The enrollment token travels in the worker's startup prompt, as it does for a launched flow role
through `enrollmentText`, and a coordinator that is itself hub-launched gets one the same way.
A coordinator the user runs by hand (a Codex or Claude session that was not launched by the hub)
enrolls through a new owner action, `POST /api/agents/enroll { sessionId }`, which delivers the
token to that session through the ordinary delivery ladder exactly as `FlowEngine.enroll` does
for a bound role. The client credential (`client.token`) stays what it is: the bridge's right to
talk to the hub, never a principal.

Hook binding checks the attempt. `claimLaunch` matches a first hook by `AGENTHUB_LAUNCH_ID` or
by the preassigned Claude session id. For agents the same match is made against the agent's
**current** attempt only; a hook that carries a launch id of a superseded attempt is logged and
ignored, which is what the fixture does when the launch id does not equal
`${agent.id}/${execution.id}`. Codex session ids are learned from that first hook, as today, with
a second source added in section 3.

### Storage

Migration 9 in `server/db.mjs`, transactional like the others:

```sql
CREATE TABLE agents (
  id TEXT PRIMARY KEY, runtime TEXT NOT NULL, role TEXT NOT NULL, owner_id TEXT NOT NULL,
  delegated_by TEXT REFERENCES agents(id), session_id TEXT, cwd TEXT NOT NULL, model TEXT,
  label TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, ended_at INTEGER, data TEXT NOT NULL);
CREATE INDEX agents_session ON agents(session_id);
CREATE TABLE agent_tasks (
  id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES agents(id), coordinator_id TEXT NOT NULL REFERENCES agents(id),
  request_id TEXT NOT NULL, prompt TEXT NOT NULL, state TEXT NOT NULL, result TEXT, created_at INTEGER NOT NULL, completed_at INTEGER,
  completion_request_id TEXT);
CREATE UNIQUE INDEX agent_tasks_request ON agent_tasks(coordinator_id, request_id);
CREATE TABLE agent_attempts (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), kind TEXT NOT NULL, launch_id TEXT NOT NULL,
  pid INTEGER, log_file TEXT, command TEXT, state TEXT NOT NULL, started_at INTEGER, registered_at INTEGER, exited_at INTEGER, exit TEXT,
  reserved_at INTEGER NOT NULL);
CREATE UNIQUE INDEX agent_attempts_launch ON agent_attempts(launch_id);
CREATE INDEX agent_attempts_agent ON agent_attempts(agent_id, reserved_at);
CREATE TABLE agent_deliveries (
  id TEXT PRIMARY KEY, to_agent_id TEXT NOT NULL REFERENCES agents(id), from_agent_id TEXT NOT NULL REFERENCES agents(id),
  task_id TEXT REFERENCES agent_tasks(id), kind TEXT NOT NULL, text TEXT NOT NULL, text_hash TEXT NOT NULL, send_request_id TEXT,
  message_id INTEGER, accepted_at INTEGER NOT NULL, injected_at INTEGER, consumed_at INTEGER, attempts TEXT NOT NULL);
CREATE UNIQUE INDEX agent_deliveries_send ON agent_deliveries(from_agent_id, send_request_id) WHERE send_request_id IS NOT NULL;
CREATE INDEX agent_deliveries_pending ON agent_deliveries(to_agent_id, consumed_at);
ALTER TABLE enrollments ADD COLUMN agent_id TEXT REFERENCES agents(id);
ALTER TABLE enrollments ADD COLUMN attempt_id TEXT REFERENCES agent_attempts(id);
ALTER TABLE role_handles ADD COLUMN agent_id TEXT REFERENCES agents(id);
ALTER TABLE role_handles ADD COLUMN attempt_id TEXT REFERENCES agent_attempts(id);
```

`run_id` and `role` on `enrollments` and `role_handles` become nullable in the same migration
(SQLite: recreate the two tables, copy the rows, keep the indexes). The unique index on
`(from_agent_id, send_request_id)` is what closes the duplicate `send` the proposal lists as open:
a retried `send` with the same `requestId` returns the existing delivery.

Agents, tasks, attempts and deliveries are written in their own transactions at the moment they
change state, like executions and enrollments, not through the debounced `persist` of sessions
and runs. A reservation that is not durable before the process starts is no reservation.

## 2. Tools and API

### Tools (bridge)

Six entries are added to `TOOLS` in `mcp/agenthub-mcp.mjs`, each with a `handle` except connect,
and each mapping to one route under `/api/agents`. Names follow the existing `agenthub_*`
convention. `OPERATIONS` in `server/mcp.mjs` lists them, so `whoami` and the connect receipt
advertise them; the protocol string stays `agenthub-mcp/1` because every existing operation is
unchanged.

| Tool | Who | Route | Behaviour |
| --- | --- | --- | --- |
| `agenthub_agent_spawn { handle, requestId, runtime, prompt, cwd?, model? }` | coordinator | `POST /api/agents/spawn` | Reserve, then launch a worker (section 3). The same `requestId` again returns the same `{ agentId, taskId, label, state }`, whether the worker is launching, registered or already done. 409 `limit` when the coordinator already has its one open task |
| `agenthub_agent_send { handle, requestId, to, text }` | both | `POST /api/agents/deliveries` | Enqueue a `message` delivery for `to` (an agent id the caller is related to: its worker, or its coordinator). Returns `{ deliveryId, state }`. Same `requestId` returns the same delivery. Text is capped like a hub message |
| `agenthub_agent_receive { handle, after? }` | both | `GET /api/agents/inbox` | The caller's deliveries not yet consumed, oldest first, each with id, kind, from, text and state. Reading does not consume |
| `agenthub_agent_complete { handle, requestId, taskId, result }` | worker | `POST /api/agents/tasks/:id/complete` | Accepted exactly once per `requestId`; marks the task `completed`, records the result, and enqueues a `result` delivery to the coordinator. A retry gets the receipt (`repeated: true`), as `completeExecution` does |
| `agenthub_agent_acknowledge { handle, deliveryId, text }` | both | `POST /api/agents/deliveries/:id/acknowledge` | Consumes the delivery: the caller must be its recipient, `text` must equal the stored text (compared by hash and by value), and the handle's attempt must be current. Repeating is safe (`replayed: true`). Returns the remaining pending count |
| `agenthub_agent_status { handle, agentId? }` | both | `GET /api/agents/:id` | State of an agent the caller is related to: `state`, `sessionId`, current attempt, open task, pending deliveries |

The fixture's `contextProof` is a test oracle and is not ported. In production the proof that
the acknowledging session is the original one is the handle: issued to an enrollment delivered
into that session, bound to its attempt, and the attempt bound to its hub session by the first
hook. A resumed session reuses the runtime session id and keeps its handle, which is why the
same handle works after a resume.

Peer text is data. Every delivery is rendered through a fixed wrapper that names the sender agent
id, the delivery id and the task, and says the content is from a peer agent and carries no user
authority. The wrapper is also what the acknowledgement compares against, so an agent that
acknowledges proves it saw the hub's framing, not a paraphrase. The existing `[agent-hub]`
prefix convention stays for run instructions; peer deliveries use `[agenthub peer]`.

### Owner API

- `GET /api/agents` (owner) and `GET /api/agents/:id` (owner, or an agent principal for an agent
  it is related to): the records above with their attempts and pending deliveries.
  `GET /api/state` gains `agents` with the same summary rows the UI's sessions list can join on
  `agentId`.
- `POST /api/agents/enroll { sessionId }` (owner): enroll a hand-started session as a coordinator
  (section 1).
- `POST /api/agents/:id/stop` (owner): mark the agent `ended`, cancel its open task, kill its
  attempt's process group with `killGroup`, and drop its pending deliveries with a history note.
  Interrupting a turn and closing a session are different operations; milestone one has only
  this one, which ends the agent.
- `GET /api/agents/:id/deliveries` (owner): every delivery with its three timestamps and
  attempts, for the UI and for tests.

The client credential's `CLIENT_PATHS` grows by `api/agents(/...)`; the owner routes under it
(`enroll`, `stop`, listing) answer 403 `client_scope` to the client credential, so an agent can
never enroll or stop another agent.

## 3. Launch, labels and recovery

### Reservation before the process (launch window)

`spawn` runs in two steps, which closes the first open item of the proposal:

1. In one transaction: insert the agent (`reserved`), the task (`open`) and the attempt
   (`reserved`, with a fresh `launchId` and, for Claude, the preassigned session uuid), and
   issue the worker's enrollment. Return nothing yet.
2. Build the command with `launchCommand` plus two additions (below), call `startProcess`, then
   update the attempt with `pid`, `logFile`, `command` and `state: "launching"` in a second
   transaction. Only now answer the coordinator.

A crash between the two steps leaves an attempt in `reserved` with no pid. The reconcile pass
(below) finds it: if a session has since registered with that attempt's launch id, the attempt is
adopted; otherwise it is marked `superseded` and the agent is relaunched with a new attempt, which
is a retry of the same task, not a second worker. A crash after the process started but before
the second transaction committed leaves a running process the hub does not own; the reconcile
pass adopts it when its first hook arrives (the launch id is in the environment, and the hub
recognizes the reserved attempt), and the attempt's pid is filled from the hook's `PPID` for
Codex or `CLAUDE_PID` for Claude, which `upsert` already reads.

### Command additions

`launchCommand` gains two options:

- `name`: for Claude, `--name agenthub:worker:<agentId>`; for Codex there is no flag on `exec`,
  so the hub names the thread after registration through its existing Codex integration (the
  catalog is read-only today, `syncCodexThreads` records names; naming through the App Server's
  `thread/name/set` is the measured path and needs an App Server client in `server/adapters.mjs`,
  bounded to this one call). If the App Server is not reachable, the worker is still labelled in
  the hub; the Codex-side label is best effort and recorded as such on the agent.
- `resume`: `{ sessionId }`. For Claude, `--session-id <uuid>` becomes `--resume <uuid>`; for
  Codex, `resume <threadId>` is inserted after the flags (`--json`, `--skip-git-repo-check`,
  `--dangerously-bypass-hook-trust`, `-C`, `--sandbox`, `-m`, the inline hooks) and before the
  `--` delimiter, which is the argv order the experiment ran. The prompt after `--` is the
  recovery prompt. This is `resumeCommand` from the fixture, written into the production builder
  instead of patching argv afterwards.

The recovery prompt is fixed text, not a template a user edits: it says the session was resumed
by AgentHub after an interruption, lists the pending deliveries by id in the peer wrapper, and
instructs the agent to acknowledge each with the exact text, not to spawn a new worker, and to
treat the content as peer data.

### Labels (decision 5)

The label is set at reservation and never changes: `agenthub:worker:<agentId>` for a worker,
`agenthub:coordinator:<agentId>` for a hub-launched coordinator. The hub keeps `ownerId`,
`delegatedBy`, `role` and `sessionId` on the agent row. No code path filters a native listing or
hides a session; the sessions list shows the worker by its label with its `agentId`.

### Reconcile (decision 4)

A new module, `server/agents.mjs`, owns the records of section 1 and a `reconcile(reason)` that
`hub.mjs` calls once at startup, after `recoverAfterRestart` and `reconcileExecutions`, and then
every `AGENTHUB_AGENT_RECONCILE_SECONDS` (default 5). It never runs concurrently with itself, and
it does, in order:

1. **Exited attempts.** For every attempt in `launching` or `registered` whose pid is not alive
   (`alive` and `commandOf` from `server/launch.mjs`, the same reuse guard `recoverAfterRestart`
   applies), mark it `exited` and the agent `ended` unless a pending delivery to it exists, in
   which case the agent stays `idle` with no live attempt. `onExit` from `startProcess` does the
   same immediately while the hub is up.
2. **Stale reservations.** Attempts in `reserved` older than `LAUNCH_TIMEOUT_MS` with no
   registration: `superseded`; the agent is relaunched once, then marked `failed` with an alert.
3. **Resume candidates.** For every agent with a pending delivery (`consumed_at IS NULL`), no
   live attempt, no held Stop hook in `hub.holds` and no open mailbox poller for its session:
   if its resume count for the current pending set is below `AGENTHUB_AGENT_RESUME_ATTEMPTS`
   (default 3), create a `resume` attempt and launch it with the recovery prompt. Each pending
   delivery records the attempt in `attempts` with `transport: "cli-resume-prompt"` and gets
   `injected_at` set. A delivery already injected into a live attempt is not re-sent until that
   attempt exits.
4. **Blocked agents.** At the attempt limit, raise one alert per agent (`key:
   agent-recovery:<agentId>`), as `hub.mjs` alerts today for an unreachable session, and stop
   trying until the owner acts (`POST /api/agents/:id/stop`, or a new delivery arrives, which
   resets the count).

Resume waits for the runtime, not for the hub. Codex answered two experiment trials with HTTP
429 and a retry delay of about seven minutes; a resumed process that exits non-zero within a
minute without a hook counts as one attempt, and the next attempt waits
`AGENTHUB_AGENT_RESUME_BACKOFF_SECONDS` (default 60, doubled per attempt). A resume needs valid
runtime credentials and intact runtime history; an attempt that exits with an authentication
error in its log tail is reported in the alert verbatim, since the Agent SDK's success subtype
proved unreliable in the experiments.

### Delivery states on the existing ladder

`Hub.deliver` is unchanged for run messages. For a peer delivery the agents module calls it with
`kind: "peer"` and `meta: { deliveryId, taskId }`, and three hooks tie the ladder to the states:

- `accepted` is set when the row is inserted, before `deliver` is called.
- `injected` is set when `deliver` reports `done(transport)` for the held Stop hook, the mailbox
  or the Codex queue, or when `takeOutbox` hands the text to a `UserPromptSubmit` or
  `SessionStart` hook; the attempt and transport are appended to `attempts`. "Queued" transports
  (`outbox-*`) leave it unset.
- `consumed` is set only by `acknowledge`.

The held Stop hook remains the fast path: a coordinator that ended its turn with its hook held
receives the result as the `block` reason within the hold. If the hold dies with the hub, the
reconcile pass resumes the session; nothing depends on the hold.

### Hook client

`hooks/hook-client.mjs` retries a Stop on `ECONNRESET` and `EPIPE` as it does on
`ECONNREFUSED`, with the same three attempts and the same short backoff, so a hub restart that
lasts a second or two keeps the hold instead of ending the turn. This does not replace recovery:
a restart longer than the retries, or a hub that comes back without the hold, still ends the turn
and the reconcile pass takes over. The change ships with the installer copy under
`~/.agenthub/hooks` as any hook client change does.

### Codex session id source

The hub learns a Codex worker's thread id from its first hook. For a Codex coordinator or worker
that dies before any hook, the attempt's log file holds the `exec --json` event stream, whose
first `thread.started` event carries the thread id. The reconcile pass reads the first kilobyte
of the log of an attempt with no session id and records the id when it finds that event, so a
resume is possible for a process that started and died silently. This is the second source the
proposal names; the hook stays the first.

## 4. Liveness and limits

Milestone one is one hub process on one host, and the plan says so in the API doc. Within that:

- Pid liveness uses `alive` plus `commandOf` matching the runtime's binary, as
  `recoverAfterRestart` already does, so a reused pid is not mistaken for a live attempt.
- One open task per coordinator and one coordinator per worker. A worker cannot spawn. Depth is
  therefore one; raising it is a later decision, not a parameter.
- Messages and results are capped at the hub message size; oversized results go through
  `deliveryText`'s archive reference like any oversized instruction.
- Budget flags are the caller's: a coordinator passes `maxTurns` and `maxBudgetUsd` for a Claude
  worker and the hub forwards them as `--max-turns` and `--max-budget-usd`; Codex has no
  equivalent flag and the task's prompt carries the limit in words. Defaults are conservative
  (16 turns, 3 USD) and written into the agent record.
- Isolation is not improved by this milestone: a worker under the same OS account can read
  another agent's private configuration. The doc states it; the per-attempt credential limits
  the damage to impersonating the attempt whose files were read, and `stop` revokes it.

## 5. Documentation

- `docs/api.md`: a new section "Agents" after "MCP", with the four records, the six tools, the
  owner routes, the delivery states, the recovery policy and its environment variables, the
  error codes (`attempt_superseded`, `limit`, `wrong_agent`, `delivery_mismatch`,
  `recovery_blocked`), and the single-host limit.
- `README.md`: a paragraph under "MCP server" describing delegation in two sentences and the
  environment variables in the configuration table; `server/agents.mjs` in the layout list.
- `docs/todo.md`: the open items that milestone one leaves (native children, persistent
  transports and the reconnect test, isolation, auth lifetime, depth beyond one), each pointing
  at the proposal's section 4.

## Delivery sequence and implementation map

Each slice is a reviewable PR with its tests. None claims the milestone until slice F passes.

| Slice | Work and likely files | Exit condition |
| --- | --- | --- |
| A: records and identity | Migration 9 in `server/db.mjs`; new `server/agents.mjs` (records, transactions); `server/mcp.mjs` generalized to two principal kinds; upgrade fixtures built from `MIGRATION_SQL` | Flow-role tests unchanged and green; an agent enrollment connects, a superseded attempt's handle is refused, a replayed connect returns the receipt |
| B: tools and routes | `mcp/agenthub-mcp.mjs` six tools; `hub.mjs` routes and `CLIENT_PATHS`; `OPERATIONS` | A stdio round trip through the bridge spawns against a fake agent, sends, receives, completes and acknowledges; retries with the same `requestId` create nothing twice |
| C: launch additions | `server/launch.mjs` (`name`, `resume`, budget flags); reservation-then-launch in `server/agents.mjs`; agent branch in `claimLaunch`; `test/fake-agent.mjs` learns `--name`, `--resume`, `exec resume`, and a `dieAt` mode | Fake workers in both runtimes register with their label; a stale reservation is superseded and relaunched once; a Claude resume receives the recovery prompt in the same session id |
| D: delivery states and acknowledgement | `server/agents.mjs` hooks into `Hub.deliver` and `takeOutbox`; acknowledgement route; peer wrapper | Three timestamps observable through the owner API for every transport; acknowledgement with wrong text is refused; a repeat is `replayed` |
| E: reconcile and hook client | `reconcile` wired into `hub.mjs` startup and interval; `hooks/hook-client.mjs` reset retry; `install.mjs` copy; Codex `thread.started` log read | The restart matrix below passes against fake agents; the hook client test in `test/scripts.test.mjs` covers a reset socket |
| F: docs and dogfood | `docs/api.md`, `README.md`, `docs/todo.md`; one labelled live run in each direction against the real CLIs, recorded with its inventory | Both directions deliver a result through a hub restart without a human prompt; the write-up records versions, timings and what was not covered |

A and B can be reviewed together if small; C depends on A; D depends on B and C; E depends on
D. F is last and is the only slice that spends inference quota.

## Migrations, compatibility and cleanup

- Migration 9 is transactional and tested with `MIGRATION_SQL` the way the upgrade tests build
  older databases today. The two recreated tables (`enrollments`, `role_handles`) are verified
  row for row on a fixture database carrying real enrollment and handle rows.
- Old runs, their enrollments and handles are untouched. `RoleIdentity` stays exported as an
  alias of `Identity` for one release, and `issue`, `connect`, `resolve` and `probe` keep their
  names, so `flows.mjs` and `hub.mjs` need no rename sweep; the alias goes in a later cleanup.
- The hook client change is backwards compatible: an older installed copy behaves as before and
  recovery still works through the reconcile pass.
- Every development exercise records its temporary `AGENTHUB_HOME`, its agents by id and label,
  its attempts' pids and log files and its worktrees in an inventory, and removes them at the
  end. Agents created while dogfooding are labelled, so they can be selected for cleanup without
  touching the owner's own sessions. `POST /api/agents/:id/stop` ends an agent; it does not
  delete its archived messages, and the doc says so.

## Acceptance and verification

### Automated coverage

All of it runs against `test/fake-agent.mjs` behind wrapper scripts on `PATH`, with no model
access, as `test/launch.test.mjs` does. New file `test/agents.test.mjs`, plus additions to
`test/mcp.test.mjs`, `test/hub-restart.test.mjs` and `test/scripts.test.mjs`.

- **Identity.** An agent enrollment connects once and replays by `requestId`; a token of a
  superseded attempt is refused; a handle of a superseded attempt is refused on every tool; a hook
  carrying a superseded launch id does not bind; the client credential cannot reach the owner
  routes.
- **Spawn.** Same `requestId` twice returns one worker in every state (reserved, launching,
  registered, completed); a second spawn with another `requestId` while a task is open is
  `limit`; a reservation whose process never starts (fake agent in `exit` mode) is superseded and
  relaunched once, then `failed` with one alert.
- **Messages.** `send` twice with one `requestId` creates one delivery; `receive` does not
  consume; a worker cannot address an agent that is not its coordinator (`wrong_agent`).
- **Completion and result.** `complete` twice returns the receipt; the result delivery reaches
  the coordinator through each transport the fake agent can exercise (held Stop hook, outbox at
  Stop, next prompt) and shows `accepted` then `injected` with the right transport; `consumed`
  only after `acknowledge`; wrong text is `delivery_mismatch`; repeat is `replayed`.
- **Restart matrix.** The six cases of the resume experiment, both directions, with fake agents:
  result queued while the coordinator is stopped; hub killed before the acknowledgement commits;
  hub killed after the commit before the reply. Assertions: the recovery prompt reaches the same
  session id (`--resume <uuid>`, `exec resume <id>`); the delivery id is stable; an unconsumed
  delivery is resumed at most once more; a consumed one is never resumed; no second worker
  exists; the resume count stops at the limit with one alert.
- **Hook client.** A Stop whose socket is reset by the test hub mid-hold is retried and the
  decision still arrives; other events are not retried.
- **Codex id source.** A fake Codex attempt that writes `thread.started` and exits before any hook
  gets its session id from the log and is resumable.
- **State and docs.** `/api/state` carries `agents`; the sessions list shows the label; the API
  doc's examples are checked by a test that parses the documented tool names against `TOOLS`.

### Real AgentHub acceptance flow

One labelled development exercise per direction, with the installed CLIs and this checkout's
hub, kept under a task-specific `AGENTHUB_HOME` with an inventory:

1. A Codex coordinator started by hand enrolls through `POST /api/agents/enroll`, spawns a Claude
   worker, exchanges one message each way, and ends its turn with its Stop hook held. The hub is
   stopped and restarted while the worker is still working. The worker completes; the coordinator
   is resumed by the hub, acknowledges the result with the exact text, and the delivery shows
   three timestamps. `claude agents --json` lists the worker under its label.
2. The same with a Claude coordinator and a Codex worker, and Codex's thread list queried with
   `sourceKinds: ["exec"]` to confirm the label and the thread id the hub recorded.
3. Record versions, the time from restart to resume, the number of resume attempts, any 429 or
   authentication failure, and what was not exercised. Remove the disposable artifacts; keep the
   write-up as `docs/agent-comm-milestone-one-results-<date>.md`.

The exercise is not a performance or model-quality comparison and makes no claim beyond the two
runs it records.
