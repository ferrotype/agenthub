# Research notes: native subagents and cross-runtime AgentHub

**Status: non-authoritative research notes.** Captured on 2026-10-27 from the
preceding discussion, public documentation and source inspection, and a read-only
review of AgentHub. This is not an accepted architecture decision, specification,
implementation plan, or description of functionality AgentHub already provides.
Recommendations below are proposals. Runtime and adapter capabilities are a
snapshot and need verification against pinned versions before implementation.
No cross-runtime integration was built or exercised for this research.

## Questions and working recommendation

Could AgentHub become a small server through which Codex and Claude delegate work,
exchange messages, and control workers across runtime boundaries? Should it reuse
native subagents, and should it interact with those children directly?

The working recommendation is a headless coordination server that reuses each
runtime's agent loop and native subagents, while owning cross-runtime delegation,
identity, messages, task state, artifacts, and recovery.

Two integration goals need to remain distinct:

- **Natural delegation:** tell Codex to delegate implementation to Opus, exchange
  messages, and receive a result. A shared tool interface and runtime adapters
  appear sufficient for this, in both directions.
- **Exact native equivalence:** an Opus worker has the same internal identity,
  context inheritance, controls, and native UI representation as a Codex child.
  The reviewed stock interfaces do not provide a portable way to guarantee this.

The coordinator can choose how to split work. The server can route and supervise
that work without requiring another LLM to make infrastructure decisions.

## Native capabilities observed in the documentation

Both runtimes support more than launching a worker and waiting for one answer.

| Aspect | Codex | Claude Code |
|---|---|---|
| Delegation | Child agents with their own execution and context | `Agent` workers with their own execution and context |
| Communication | Agent messages, follow-up work, mailbox waiting, interruption | `SendMessage`, completion notifications, resumable workers |
| Hierarchy | Agent tree with parent/child identities | Nested subagents; separate experimental Agent Teams functionality |
| External integration | App Server threads, turns, events, and collaboration activity | Agent SDK execution, events, and subagent correlation |
| Cross-runtime spawning | No documented native option reviewed that turns a child into a Claude Code runtime | No documented native option reviewed that turns a child into a Codex runtime |

Codex's V2 collaboration interface distinguishes queue-only messages from follow-up
work that can start an idle child. Its tools include spawning, messaging, waiting,
listing, and interruption. Claude's current subagent documentation also describes
messaging and nested delegation; older descriptions of subagents as strictly
one-shot workers without peer communication are insufficient for this comparison.

These features do not establish a shared Codex–Claude network. Selecting a model
name does not switch the surrounding runtime. Codex custom agent configuration
inherits the parent's provider and operational boundaries; a foreign model name
is not an instruction to launch Claude Code.

Sources: [Codex subagents][codex-subagents], [Claude SDK subagents][claude-subagents],
[Codex agent control source][agent-control].

The following division is a proposed default, rather than a fixed routing policy:

| Scenario | Candidate mechanism |
|---|---|
| Fable coordinates Opus workers within Claude | Native Claude subagents |
| Astra coordinates other Codex workers | Native Codex subagents |
| Astra coordinates Opus workers | AgentHub launches and manages Claude sessions |
| Fable or Opus coordinates Astra workers | AgentHub launches and manages Codex sessions |
| A worker communicates across runtimes | AgentHub messaging |

Hub-managed workers can also be useful within one runtime when their lifecycle,
ownership, or recovery must be independent of the original coordinator. Model
names here express the scenarios discussed, not a performance recommendation;
availability should come from the connected runtime.

## Existing adapters: evaluate ACP before duplicating them

The [Codex ACP adapter][codex-acp] wraps Codex App Server. The
[Claude ACP adapter][claude-acp] wraps the Claude Agent SDK. Both expose subagent
information, subject to protocol and capability negotiation.

Their current documentation shows why visibility and control need separate
capabilities:

- The Codex adapter exposes child histories and lifecycle events, but its
  subagent documentation says it does not support targeted child cancellation or
  closing.
- The Claude adapter exposes cancellation for running children, but explicitly
  says a client cannot prompt or otherwise change a child.
- These surfaces include evolving draft protocol support. The adapters do not
  necessarily implement the same draft revision or the same controls.

Sources: [Codex adapter subagent contract][codex-acp-subagents],
[Claude adapter subagent contract][claude-acp-subagents]. These observations came
from the current repository documentation, not an integration test of a pinned
published package.

A possible first step is to test the adapters against a small AgentHub capability
contract. Reuse them where they satisfy it; use direct App Server or Agent SDK
integration where necessary controls or message semantics are missing. AgentHub's
core should not assume every adapter supports every operation.

## Proposed server boundary

```mermaid
flowchart TD
    U[User] --> C[Coordinator: Codex or Claude]
    C <-->|AgentHub MCP tools| H[AgentHub server]

    H --- D[(Agents, tasks, messages, artifacts)]
    H <-->|Runtime adapter| X[Codex sessions]
    H <-->|Runtime adapter| Y[Claude sessions]

    X --> XS[Native Codex subagents]
    Y --> YS[Native Claude subagents]

    XS -. Scoped hub tools .-> H
    YS -. Scoped hub tools .-> H
```

Candidate server responsibilities:

1. **Agent identity and discovery:** runtime, model, owner, workspace, capabilities,
   and current state.
2. **Delegation:** create workers, assign work, and track attempts and results.
3. **Messaging:** durable inboxes, sender attribution, replies, and delivery receipts.
4. **Lifecycle:** start, resume, interrupt, cancel, and reconcile after disconnection.
5. **Shared artifacts:** specifications, findings, patches, commits, and test results.
6. **Execution boundaries:** permissions, workspace ownership, concurrency, and budgets.

Existing flows could become clients of these services. An implementor/reviewer
flow would be one coordination policy; an Astra coordinator dynamically creating
three Opus workers would be another. The UI could remain an optional observer and
control client.

## How cross-runtime spawning could work

Both runtimes would receive the same AgentHub MCP tools and concise instructions
about when to use them. An illustrative request is:

```json
{
  "tool": "agenthub.spawn",
  "runtime": "claude-code",
  "model": "opus",
  "task": "Implement the parser changes described in artifact spec-42",
  "workspace": {
    "strategy": "worktree",
    "base": "commit-sha"
  }
}
```

This is a proposed interface, not an existing AgentHub API. The server would create
a Claude session, register its identity, start the assignment, and return a handle
immediately. The coordinator could continue other work, send messages, or wait for
events.

The reverse would use `runtime: "codex"` and an available Codex model. Runtime
credentials, model access, and permissions would need to be configured separately.

To the coordinator, both directions could offer the same operations: spawn,
message, inspect, wait, and receive a result. Internally, an Opus worker created by
Astra would be a Claude session delegated by a Codex agent. Its operation should
not depend on appearing in the stock Codex native subagent panel.

A native wrapper that merely calls AgentHub is another possible integration, but
adds an intermediate agent, context, and lifecycle. It would need a demonstrated
benefit before becoming the default.

## Native children: observe broadly, control according to ownership

Two classes of agent would help avoid conflicting schedulers:

| Class | Proposed AgentHub responsibility |
|---|---|
| Hub-managed agent | Own assignment, delivery, lifecycle, and recovery |
| Native child observed through a runtime | Track it and expose only supported, authorized controls |

A native child could use AgentHub tools to communicate with another agent when
allowed. That does not imply the hub should independently schedule it while its
native parent also schedules it.

For example, an Opus worker may create two native Claude helpers. Astra usually
needs the Opus worker's progress and result. The hub can record the full subtree
without making every helper an independently managed worker. Runtime maintenance
agents should also be distinguished from user-delegated work.

Two relationships should be represented separately:

```text
delegated_by       Who assigned this work?
runtime_parent    Which native session contains this agent?
```

For an Opus worker created by Astra, `delegated_by` points to Astra, while
`runtime_parent` may be empty because Opus is a root Claude session. Its native
helpers have Opus as their runtime parent.

Agent, session, task, and attempt should also be distinct. A session can perform
multiple tasks, and a task can survive an interrupted attempt. A session the hub
merely discovered or attached to should advertise different capabilities from a
session whose execution connection the hub owns. Discovering a thread ID does not
establish ownership of its live runtime.

## Delivery, wake-up, and completion semantics

A shared MCP interface lets agents request actions. It does not by itself ensure
that a worker's later result enters an idle coordinator's context.

Adapters would need to handle three cases:

- **Active recipient:** queue or inject at a supported execution boundary.
- **Idle recipient:** start a continuation when the message calls for work.
- **Disconnected recipient:** retain the message and deliver after recovery.

Informational messages and new assignments should be separate operations. A note
such as "I found a relevant test" need not start another inference turn.

Delivery state and task state should also be separate:

```text
delivery: accepted -> queued -> injected
task:     running -> completed / failed / cancelled
```

Acceptance does not prove the model read a message. A turn ending does not prove
an assignment is complete. Explicit task results can carry artifact references,
validation evidence, and unresolved issues. Delivery receipts should only claim
what the adapter can establish.

Codex App Server provides persistent thread and turn control, while Claude's
streaming SDK interface supports ongoing interaction. These appear to be better
foundations for managed workers than repeatedly launching one-shot CLI commands.
The integration needs to preserve agent-message provenance; rendering an envelope
as text is not a substitute for enforcing authority on the server.

Sources: [Codex App Server][app-server], [Claude streaming input][claude-streaming].

## Candidate minimal API and reliability properties

The names below are illustrative and do not define a committed public API.

| Operation | Purpose |
|---|---|
| `spawn` | Create a worker and start an assignment |
| `assign` | Give an existing agent new work |
| `send` | Send an attributed message |
| `inspect` / `list` | Discover agents, tasks, and supported controls |
| `wait` / `events` | Receive changes using durable cursors |
| `interrupt` / `cancel` | Stop current execution or cancel an assignment |
| `publish_result` | Finish an assignment with artifact references |

Properties worth validating before relying on the design:

- Idempotent spawn and assignment requests prevent transport retries from creating
  duplicate workers.
- Durable messages and results survive server restart. Recovery reconciles uncertain
  execution state rather than blindly spawning another attempt.
- Cancellation has explicit propagation rules across delegated work. Interrupting
  a turn, cancelling a task, and closing a session are different operations.
- Delivery can be retried and deduplicated without claiming exactly-once execution
  of external side effects.
- Waiting for a child does not hold a global execution slot or lock that prevents
  the child from running.
- Concurrent edits use isolated worktrees or explicit file ownership, with a
  defined integration responsibility and common starting revision.
- Peer messages cannot grant user permissions. Caller identity comes from trusted
  runtime or transport metadata, not an arbitrary `from` field.
- If native children inherit a shared MCP credential, self-reported child IDs
  cannot establish independent identity. Child attribution needs verified runtime
  correlation or more narrowly scoped credentials.
- Budgets, depth, and concurrency have explicit scopes. Hub limits alone cannot
  guarantee control of every hidden native child; runtime enforcement and usage
  visibility need separate verification.

Cross-runtime context could be a task brief, constraints, relevant excerpts, and
artifact references. Opaque model state and provider-specific conversation state
are not portable context formats.

A single server with SQLite and a durable outbox seems sufficient to explore
these semantics. Distributed infrastructure is not a prerequisite.

## Implications for the current AgentHub code

The following observations describe the files inspected during this research;
line locations and implementation details can change.

| Current code | Observation | Possible direction |
|---|---|---|
| [`server/mcp.mjs`](../server/mcp.mjs), `RoleIdentity.resolve` | MCP identity depends on a running flow and role binding | General agent identity independent of flows; roles reference that identity |
| [`server/launch.mjs`](../server/launch.mjs) | One-shot CLI processes are kept alive through held Stop hooks | Persistent runtime connections for managed workers |
| [`server/hub.mjs`](../server/hub.mjs), `deliver` | Messages to working sessions wait until the turn ends | Capability-aware steering, queueing, and continuation |
| [`server/hub.mjs`](../server/hub.mjs), subagent hook cases | Lifecycle hooks become text events on the parent | Structured child identities, relationships, and lifecycle events |

Durable messages, artifacts, enrollment mechanisms, and execution history remain
useful. The proposed change is to generalize ownership beyond flow roles, while
retaining hooks and discovery as compatibility or observation paths where useful.

There is a possible deeper Codex integration later. The public `AgentControl`
trait abstracts agent operations. Its comments explicitly say these Rust
contracts do not define a wire protocol and leave remote ownership, retries, and
recovery to backend work. This suggests a source-level integration route; it does
not establish a ready-made stock-client extension or a tested Claude backend.
Maintaining a custom Codex build is not the proposed first milestone.

Source snapshot: [`AgentControl` at `155dde7ff60b178ec4ba7154b2e48c6071eb5001`][agent-control].

## Open questions and a possible first experiment

The most useful first experiment would be symmetric delegation: Codex creates a
Claude worker, Claude creates a Codex worker, both exchange messages and return
artifacts, and results survive a hub restart. Native subagent observation could be
tested alongside that; direct controls should follow demonstrated capabilities.

Questions still requiring implementation evidence:

- Which pinned ACP adapter versions cover the required lifecycle and delivery
  semantics, and where are direct runtime APIs necessary?
- Can result arrival reliably wake an idle coordinator in each managed runtime?
- What can be supported for existing desktop sessions that the hub did not launch?
- How can each native child receive a verifiable identity when MCP configuration
  is inherited?
- Which cancellation and budget limits can actually propagate through mixed
  native and hub-managed descendants?
- How should interrupted assignments be reconciled without duplicate work or
  misleading completion states?

These are research directions, not acceptance criteria for an approved project.

## Reading and source references

- [OpenAI: Unlocking the Codex harness][harness-article] explains App Server and
  persistent execution architecture.
- [OpenAI: Codex as a platform][platform-article] discusses what the harness
  supplies and what the surrounding application owns.
- [Anthropic: How we built our multi-agent research system][research-article]
  discusses delegation, context boundaries, and artifact-based handoffs. It is
  architecture background, not a current Claude Code API reference.
- [Codex subagents][codex-subagents] and [Claude SDK subagents][claude-subagents]
  describe native worker configuration and behavior.
- [Codex App Server][app-server] and [Claude streaming input][claude-streaming]
  describe programmatic execution interfaces.
- [Codex ACP][codex-acp] and [Claude ACP][claude-acp] are existing runtime adapters;
  their draft subagent contracts need version-specific verification.

[codex-subagents]: https://learn.chatgpt.com/docs/agent-configuration/subagents
[claude-subagents]: https://code.claude.com/docs/en/agent-sdk/subagents
[app-server]: https://learn.chatgpt.com/docs/app-server
[claude-streaming]: https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode
[codex-acp]: https://github.com/agentclientprotocol/codex-acp
[claude-acp]: https://github.com/agentclientprotocol/claude-agent-acp
[codex-acp-subagents]: https://github.com/agentclientprotocol/codex-acp/blob/main/docs/subagent-sessions.md
[claude-acp-subagents]: https://github.com/agentclientprotocol/claude-agent-acp#subagent-sessions
[agent-control]: https://github.com/openai/codex/blob/155dde7ff60b178ec4ba7154b2e48c6071eb5001/codex-rs/core/src/agent/api.rs
[harness-article]: https://openai.com/index/unlocking-the-codex-harness/
[platform-article]: https://developers.openai.com/blog/codex-as-a-platform
[research-article]: https://www.anthropic.com/engineering/multi-agent-research-system
