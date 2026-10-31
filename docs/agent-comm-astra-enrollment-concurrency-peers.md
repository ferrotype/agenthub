# MCP enrollment, concurrent workers, and peer communication

Implementation proposal and working notes, 2026-10-31. This document describes
the next implementation; it is not evidence that the capabilities already work.
Validation and remaining limitations are recorded at the end as work proceeds.

## Intended workflow

The user starts an ordinary Codex or Claude Code session and asks it to delegate
work through AgentHub. That same session becomes the coordinator. It can launch
several Claude Code or Codex workers, collect results independently, steer or
cancel individual workers, and keep working while they run. No additional
coordinator process or native proxy subagent is required in either direction.

Workers on this assignment can discover and message each other. AgentHub supplies
standard coordination instructions automatically; the user need not author them
for every task. Workers decide when communication helps. Reliable delivery is a
protocol requirement; spontaneous useful communication is model behavior to
evaluate separately.

## 1. Enroll the calling session through MCP

Add `agenthub_agent_enroll({ ticket, requestId })`, returning an attempt-bound
coordinator handle directly, with the same receipt on retry. HTTP backing route:
`POST /api/mcp/agent-enroll`. Keep owner enrollment available separately.

The shared MCP connection identifies an installed client, not a conversation.
Do not accept a caller-selected session ID as proof of identity, select the most
recent session, or infer identity from the shared bridge process. Instead:

1. SessionStart and UserPromptSubmit hooks supply a short-lived enrollment ticket
   in additional context to an eligible ordinary session, with instructions for
   calling the tool if cross-runtime delegation is needed. This does not enroll
   or launch anything automatically.
2. The ticket is bound to the hook-observed runtime/session and a durable session
   generation. Use a server-only signing secret, never the shared MCP credential.
   Bind observed process/attempt identity where available. Reject tickets from
   an ended, replaced, or stopped session generation.
3. Redeeming the ticket creates or reconnects that session's coordinator through
   the existing identity machinery. An identical retry must not revoke an active
   handle, create another coordinator, or deliver a second enrollment prompt.
   A worker cannot promote itself into a coordinator through this route.
4. Persist ticket generation/replay state transactionally. Never put tickets,
   secrets, or handle receipts into public session state, SSE, or ordinary logs.
   A hub restart must preserve valid identity and replay behavior.

No hook context means no authenticated automatic enrollment. Explain the missing
hook/session prerequisite instead of silently enrolling another conversation.
Fresh real CLI and GUI sessions must verify that each runtime actually presents
the hook context to its model. Existing sessions receive it on a later user turn.

## 2. Multiple concurrent workers

Keep the existing agent/task/attempt/delivery records. They already permit many
tasks per coordinator. Replace the one-open-task restriction with a configurable
concurrent-worker limit (`AGENTHUB_AGENT_MAX_WORKERS`, default 8). Reservations and
launches count immediately, before asynchronous process startup. A replay of a
spawn request returns its original receipt even at capacity. This is an operating
limit, not a one-worker workflow restriction.

Add an optional short `name` to spawn for meaningful peer discovery. Keep the
existing `agenthub:worker:<id>` runtime label and visible worker sessions.

Expose `tasks` in coordinator status and connection receipts; preserve singular
`task` for existing clients. Results identify their worker, task, and delivery.
Reading or acknowledging one result must not consume another. Launch failures,
completion, and recovery are independent per worker.

Add `agenthub_agent_cancel({ handle, agentId, reason? })`, backed by
`POST /api/agents/:id/cancel`. A coordinator may cancel only its own workers.
Cancellation is repeatable and leaves siblings running. Coordinator stop/failure
must close every open task and stop every live child, including children with
completed tasks but pending delivery work. Fence the coordinator before awaiting
child termination so new spawns cannot enter during shutdown.

Audit every use of the singular task helper. Worker-only queries may stay
singular; coordinator listing, failure and cancellation must handle all tasks.
Recovery stays per agent/attempt, with multiple pending results acknowledged
independently after restart. Preserve attempt fencing and manual takeover rules.

## 3. Peer discovery, messaging, and coordination context

Add `agenthub_agent_peers({ handle })`, backed by `GET /api/agents/peers`, returning
a small current roster. Entries include agent ID, name/label, runtime, state,
task ID/state and a bounded assignment summary. Include the coordinator and the
workers in this caller's assignment, with no handles, credentials, full prompts,
private inboxes, results, or attempt logs. Refreshing discovers later spawns.

Extend the existing `agenthub_agent_send` authorization to allow siblings with
open tasks under the same live coordinator. Do not broaden the existing full
status authorization: the right to message a sibling does not give access to its
inbox/history. Same folder or runtime is not a collaboration boundary. Attribute
the delivery to the recipient's task and its authenticated sender.

Reuse durable delivery, receive, and acknowledge. Accepted, injected, and consumed
remain separate; only an explicit acknowledgement consumes a message. Accepted
messages survive restart. Idempotent send retries return the original receipt
even if the task subsequently closes. New messages to closed tasks are rejected.
Messages queued before completion remain pending and can require a bounded resume
to acknowledge; task completion never silently acknowledges them. Explicit
cancellation may drop them, recorded as dropped rather than consumed.

AgentHub adds a common coordination paragraph to worker startup/reconnect context
and descriptive MCP tool metadata. It tells workers to discover peers and share
relevant dependencies, interface changes, conflicts, or blockers when doing so
helps their assigned work. It also explains that peers can be started later,
messages do not confer user permission, and routine chatter is unnecessary.
There is no forced broadcast schedule or requirement to relay every update.

Delivery uses the existing runtime adapters and hook opportunities. A send is not
a guarantee of interrupting an active reasoning/tool call. Test actual receipt
and acknowledgement separately from the model's decision to initiate a message.

## Implementation slices and ownership

1. Session-bound bootstrap and MCP enrollment, with identity/replay tests.
2. Concurrent lifecycle, independent cancellation, roster and sibling messaging,
   with reservation, shutdown, isolation, and restart tests.
3. MCP schemas/descriptions, explicit headless grants, installer checks, and user
   documentation. No live installation change is necessary to implement these.
4. Integration review and regression suite, then isolated real-runtime acceptance
   in both directions. GUI coverage requires usable GUI sessions; synthetic tests
   are not evidence of GUI session binding or spontaneous cooperation.

## Acceptance and development hygiene

- Enrollment: Claude and Codex hook tickets; tampering, expiry, wrong generation,
  ended/worker sessions, same-request replay, restart replay, and no public leaks.
- Concurrency: simultaneous reservations; cap/retry behavior; out-of-order
  results; independent acknowledgement; single cancellation/failure; stop-all;
  restart with multiple outstanding results; manual takeover regression.
- Peers: mixed runtimes; discovery after later spawn; sibling send and ACK;
  cross-coordinator rejection; status privacy; closed-task/race behavior; pending
  message recovery; source attribution.
- MCP: all tools exposed over stdio and mapped to scoped routes; permission audits
  include the new tools; existing flow tools continue to work.
- Real behavior: independent tasks with a shared dependency, ordinary task prompts
  plus AgentHub coordination context. Record what workers actually chose to send;
  do not treat a prompted synthetic exchange as proof of autonomous cooperation.

Use a dedicated temporary task directory and isolated `AGENTHUB_HOME` by default.
Inventory paths and owned process/session IDs there. Stop owned processes and
remove only those disposable artifacts after testing. Explicitly authorized live
dogfooding must inventory its exact test sessions and agents and use the existing
cleanup interfaces. Retain only sanitized evidence, with its cleanup instructions.

## Implementation and validation record

Implemented on `codex/mcp-enrollment-parallel-workers`, based on merged PR #24.
Bridge 0.5.0 adds three tools (19 total); existing installations need the normal
bridge reinstall/client reload and any intended explicit grants for the new tools.
The initial implementation and CLI acceptance left the live installation alone;
the subsequent authorized live update and GUI acceptance are recorded below.

Implementation uses `server/core/agent-bootstrap.mjs` for signed hook tickets and
private SQLite metadata, with no schema migration. Tickets expire after ten
minutes; a fresh user turn supplies another. Stop, session replacement/end, and
owner re-enrollment invalidate the generation. Redeemed-ticket receipts are
retained privately like enrollment history; unused hook tickets create no receipt
rows. Worker lifecycle, discovery, messaging and cancellation live in
`server/core/delegation.mjs`. Standard coordination guidance reaches worker startup
prompts, connect receipts, and MCP initialization/tool descriptions.

Review identified and fixed two authorization issues before completion: workers
could indirectly see sibling results through coordinator status, and an unused
ticket issued before owner re-enrollment could regain a handle after revocation.
Worker coordinator-status views now contain only metadata and their own task
information; re-enrollment invalidates both used and unused old tickets. Fresh
human turns can create a new coordinator after an explicit stop.

Validation on Node 24.22.1:

- Final `npm test`: **565 passed, zero failures, zero skips**. Includes nine
  bootstrap tests, eleven concurrency/peer tests, shared-bridge MCP identity and
  scope tests, and existing recovery/manual-takeover/installer/UI regressions.
- Real Codex CLI 0.163.0 enrolled itself through its ordinary hook ticket and
  launched two concurrent Opus workers. Both results and four sibling messages
  were acknowledged.
- Real Claude Code 2.1.311 (Fable coordinator) enrolled itself and launched two
  concurrent `gpt-6-astra` workers. Both results and two sibling messages were
  acknowledged.
- Worker tasks described complementary schema/validation assignments; they did
  not prescribe a message exchange. AgentHub supplied its normal coordination
  guidance. These two runs demonstrate chosen communication, not a guarantee
  that future workers will communicate usefully on every assignment.

The real CLI runs preceded final owner-reissue hardening and legacy-receipt
guidance changes; those paths were regression-tested afterward. Exact tested
source hashes, final source hashes, and sanitized receipts are recorded in
[CLI evidence](../experiments/agent-comm/astra-capabilities-cli-results.json).
The [inventory](../experiments/agent-comm/astra-capabilities-cli-inventory.json)
records seven owned process groups, all verified absent, and removal of the real
test runtime directory. No live hub data, user MCP settings or runtime credentials
were changed. Task-scoped copies, raw transcripts and other disposable fixtures
were removed after validation. Retain the two evidence JSON files as test history;
remove them together when no longer needed.

### Authorized live update and GUI acceptance, 2026-10-31

Updated the installed MCP bridge for both Codex and Claude Code using the normal
installer and gracefully restarted `com.cristian.agenthub` against this checkout.
There were no active agents, active flows, or held delivery connections before
the restart. Both MCP doctors passed with the normal environment and minimal GUI
PATH, advertising bridge 0.5.0 and 19 tools. The existing Node 24 launcher and
matching installed hooks were retained. No permanent tool-permission grants were
added; this records successful calls under the tested GUI permission modes, not
a claim that every unattended configuration has sufficient grants.

Two disposable native GUI chats used their own hook tickets with
`agenthub_agent_enroll`, repeated the identical enrollment request, and reported
the same coordinator and handle. Neither used owner HTTP enrollment, a manually
selected session ID, or another chat's ticket. Both reported `GUI_ENROLLMENT_PASS`:

- Codex GUI coordinator `agf8c5a403` launched two Claude Opus workers before either
  task finished. Both tasks completed and both exact result deliveries were
  acknowledged, leaving zero pending deliveries.
- Claude Desktop coordinator `ag6e790dd7` launched two Codex workers before either
  task finished. Both tasks completed and both exact result deliveries were
  acknowledged, leaving zero pending deliveries. One result arrived through the
  Stop hook; the coordinator read the other with `agenthub_agent_receive`.

The Codex GUI chat was created with the app connector, with explicit user
permission; Claude Desktop was operated through its native GUI. The tests used
small fixed-result tasks, so they establish enrollment, replay, concurrent launch,
and consumption, not useful peer collaboration or edit isolation. The earlier
real CLI acceptance is the evidence for workers choosing to message siblings.

Both coordinator enrollments and all four workers were stopped through the owner
API. All four owned process groups were verified absent. The two GUI chats and two
Codex worker chats were archived, and the six test sessions were forgotten in the
hub. These are soft cleanup operations: native transcripts, hub agent/task/delivery
history and archived messages remain. The old `Calc.py teammate probe` was untouched.
The dedicated temporary directory was removed after saving sanitized
[GUI evidence](../experiments/agent-comm/astra-capabilities-gui-results.json) and
[inventory](../experiments/agent-comm/astra-capabilities-gui-inventory.json).

No automatic binding is claimed for clients that do not deliver the installed
hook context. Mixed-runtime sibling routing is covered by integration fixtures;
the real sibling pairs each used the same runtime. Shared-worktree edit isolation,
nested worker spawning, and coordination between unrelated coordinator assignments
remain outside this implementation.

### Remote Control observation and possible follow-up

`Calc.py teammate probe` appears in Claude Desktop's **agenthub Remote Control**
group. Its visible prompt matches the October 27 interactive CLI teammate probe
recorded in the earlier research. Those CLI launches used neither `-p` nor an
explicit Remote Control flag. This machine currently has
`remoteControlAtStartup: true` in Claude settings and
`preferences.ccRemoteControlDefaultEnabled: true` in Desktop configuration.
Automatic Remote Control is therefore the likely explanation; the historical
setting value was not independently recovered, and the removed probe transcripts
prevent an exact local-UUID-to-remote-ID match.

Remote Control lets the GUI operate a session running on the local machine. It
does not turn that process into a native Desktop-created session. A remote history
entry can remain after the CLI is gone, explaining the probe's disconnected state.
See Anthropic's [Remote Control settings](https://code.claude.com/docs/en/remote-control#enable-remote-control-for-all-sessions)
and [Desktop visibility controls](https://code.claude.com/docs/en/desktop#control-which-sessions-appear-on-your-other-devices).

An optional Claude CLI plus Remote Control launcher could let AgentHub create a
GUI-accessible session without asking the user to create and submit a native GUI
chat. This is a follow-up hypothesis, not an implemented or accepted launch path.
Current workers use `claude -p` with `stream-json` and an optional print-only
`--max-budget-usd` cap. Remote Control uses an interactive session, so the adapter
needs different I/O and a replacement or explicit omission for that budget cap.
Background `--bg` has a supervisor and is incompatible with `-p`. A new adapter
must establish process ownership, session identity, hooks, cancellation and
recovery, and avoid competing with Claude's supervisor. See the
[CLI reference](https://code.claude.com/docs/en/cli-reference)
and [supervisor lifecycle](https://code.claude.com/docs/en/agent-view#the-supervisor-process).
