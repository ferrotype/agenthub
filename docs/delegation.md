# Delegation

A Claude Code or Codex session can start workers in either tool, talk to them and collect their results. The hub owns identity, delivery and recovery.

[How it works](#how-it-works) · [Set up](#set-up) · [Use it](#use-it) · [Who can talk to whom](#who-can-talk-to-whom) · [Deliveries](#deliveries) · [Manage workers](#manage-workers) · [Recovery](#recovery) · [Headless permissions](#headless-permissions) · [Limits](#limits) · [Troubleshooting](#troubleshooting)

## How it works

![A coordinator spawns workers through the hub, and each result comes back as a delivery](assets/delegation.svg)

| Term | Meaning |
| --- | --- |
| **Coordinator** | The session that delegates: your ordinary session, once enrolled |
| **Worker** | A session the hub launches for one task, labelled `agenthub:worker:<id>` |
| **Task** | The assignment. One per worker, written by the coordinator. |
| **Attempt** | One process for an agent. A resume is a new attempt in the same runtime session. |
| **Delivery** | A message or result between agents, kept until the recipient acknowledges it |
| **Handle** | The credential for tool calls, bound to one attempt |

## Set up

1. Install the hooks: `node install.mjs`.
2. Install the MCP server for your client: `node cli/agenthub.mjs mcp install --client claude-code` or `--client codex`.
3. Start a new session, so it sees the tools and gets a ticket.
4. For unattended workers, grant the tools. See [Headless permissions](#headless-permissions).

## Use it

Ask your session in plain words:

> Use AgentHub to delegate the implementation and tests to separate Opus workers.

**What happens**

| Step | Who | Tool |
| --- | --- | --- |
| 1. A short-lived ticket arrives in hook context | Hub | |
| 2. Enroll as coordinator, get a handle | Coordinator | [`agenthub_agent_enroll`](mcp-tools.md#agenthub_agent_enroll) |
| 3. Start a worker for each task | Coordinator | [`agenthub_agent_spawn`](mcp-tools.md#agenthub_agent_spawn) |
| 4. Connect with the token in its startup prompt | Worker | [`agenthub_session_connect`](mcp-tools.md#agenthub_session_connect) |
| 5. Find teammates, share what matters | Worker | [`agenthub_agent_peers`](mcp-tools.md#agenthub_agent_peers), [`agenthub_agent_send`](mcp-tools.md#agenthub_agent_send) |
| 6. Finish with the result as text | Worker | [`agenthub_agent_complete`](mcp-tools.md#agenthub_agent_complete) |
| 7. Read the result and acknowledge it | Coordinator | [`agenthub_agent_receive`](mcp-tools.md#agenthub_agent_receive), [`agenthub_agent_acknowledge`](mcp-tools.md#agenthub_agent_acknowledge) |

**Enrollment tickets**

- The hub adds a ticket at `SessionStart` and `UserPromptSubmit` for an eligible session.
- Eligible means a live, hooked, ordinary session that is not a worker, a helper or a flow role.
- A ticket expires after 10 minutes. A new user turn brings a fresh one.
- Enrollment is optional and starts no worker.
- Once a coordinator has a live handle it gets no more tickets. It keeps using its handle.
- A ticket is a bearer credential. Do not forward it to another agent.

**Worker defaults**

| Setting | Default |
| --- | --- |
| Folder | The coordinator's folder |
| Model | The runtime's own default |
| Claude permissions | `auto` |
| Codex sandbox | Your configured sandbox if allowed, else `workspace-write` |
| Claude budget | `--max-budget-usd 3`; Codex has no equivalent |

Give each worker a `name`. Without one, its siblings see the first 240 characters of its prompt in the peer roster.

## Who can talk to whom

| From | To | Allowed |
| --- | --- | --- |
| Coordinator | Its worker | While both are live, also after the task completes |
| Worker | Its coordinator | While both are live, also after the task completes |
| Worker | Sibling worker | While both tasks are open, under the same live coordinator |
| Anyone | Another assignment | Refused with 403 `wrong_agent` |

## Deliveries

Peer text reaches the recipient wrapped as `[agenthub peer] Delivery <id> from agent <from>: …`. The wrapper says the content is data with no user authority, and how to acknowledge it.

| State | Meaning |
| --- | --- |
| `accepted` | Recorded by the hub |
| `injected` | Handed over by a transport, or read with `agenthub_agent_receive` |
| `consumed` | The recipient acknowledged it with the exact text |
| `dropped` | A cancel or stop dropped it. It is not retried. |

- Delivery is durable but not immediate. A message arrives at the next supported opportunity, using the ordinary [delivery paths](../README.md#message-a-session).
- A worker or coordinator that ends a turn with an open task has its Stop hook held, so the next delivery arrives right there.
- A delivery accepted before a worker registers goes out at its first hook.
- Until acknowledged, a delivery can arrive again with each new attempt, including through a resume. Once acknowledged it never returns, even after a restart.
- Acknowledging the last pending delivery resolves the agent's recovery alert.
- Completing a task does not acknowledge messages still pending.
- The hub verifies the sender and wraps the text. It does not read or filter it.

## Manage workers

| To | Do |
| --- | --- |
| See workers | **Sessions** lists them by label. `GET /api/agents` lists agents, and `GET /api/agents/:id` has the details. |
| Cancel one worker, as coordinator | [`agenthub_agent_cancel`](mcp-tools.md#agenthub_agent_cancel); siblings keep running |
| Stop an agent, as owner | [`POST /api/agents/:id/stop`](api.md#agent-routes-for-the-owner). Stopping a coordinator stops its live workers. |
| Enroll a session by hand | [`POST /api/agents/enroll`](api.md#agent-routes-for-the-owner) with its `sessionId` |
| Replace a lost handle, as coordinator | [`agenthub_agent_enroll`](mcp-tools.md#agenthub_agent_enroll) with the proof from its hook context returns a handle for the same agent |
| Replace a lost handle, as owner | The enroll call above. It revokes the old token and handles and delivers a new token. |

**Agent states**

| State | Meaning |
| --- | --- |
| `reserved` | Records written, no process yet |
| `launching` | Process started, no hook yet |
| `registered` | A hand-started coordinator, once enrolled |
| `working` | A managed process has registered and runs, in a turn or held |
| `idle` | No live process. A worker stays here while its task is open or a delivery is pending, and a coordinator until the owner stops it. A delivery or a resume can still reach it. |
| `ended` | Stopped or finished |
| `failed` | Could not start |

**Child processes.** A managed attempt owns its whole process group. When the runtime exits, the hub stops whatever is left, so a dev server a worker started does not outlive it. Start anything that must keep running under your own service manager. The hub never stops a hand-started session's process.

## Recovery

An agent with pending deliveries, no live process, no held Stop and no mailbox poller is resumed in its original session: `claude -p --resume` or `codex exec resume`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `AGENTHUB_AGENT_RECONCILE_SECONDS` | `5` | How often this is checked |
| `AGENTHUB_AGENT_RESUME_BACKOFF_SECONDS` | `60` | Wait between resumes, doubled per attempt |
| `AGENTHUB_AGENT_RESUME_ATTEMPTS` | `3` | Resumes before it blocks and alerts you |

**What a resume does**

- Revokes old credentials and supplies a fresh enrollment in its prompt.
- Asks the session to reconnect, then read and acknowledge pending deliveries.
- Keeps the runtime session and its context.

**What it needs:** valid runtime credentials, intact runtime history and the original folder.

**When recovery blocks**

| Situation | Result |
| --- | --- |
| The retry limit is reached, or no runtime session id exists | One `agent-recovery:<id>` alert |
| A launch outcome is unknown | An alert, and no second process. A matching late hook can still adopt it. |
| A known process failed to register | It must be stopped first; workers get at most one fresh launch retry |
| Cleanup of a process group is unconfirmed | A warning, and no replacement |
| A hand-started session's liveness is `unknown` | Deliveries are kept, and nothing resumes until a fresh hook or process evidence settles it. An unidentified restart needs a stop and a fresh enrollment. |

**Continuing a worker by hand**

- After a managed attempt has ended and its process group is gone, a `SessionStart` or `UserPromptSubmit` hook from that session, with the runtime PID, opens a new attempt.
- The agent and task stay the same, old credentials are revoked and the hook delivers a fresh enrollment.
- Stopping an agent or finishing a worker does not block ordinary hooks on that session.

A stopped agent is never resumed. A hub restart keeps the records, and CLI resume restores a stopped session; it does not reattach to a running one.

## Private task boards

Use `agenthub_board_post` to add tasks to `tree:<coordinatorId>`. Workers list that board, claim one with `agenthub_board_claim`, and publish progress when useful. No board write sends a message or wakes a session.

- Claiming is atomic: one worker wins; another gets 409 `already_claimed`.
- The holder finishes with `done: true`, or by posting a `result` whose evidence names the task post.
- A result from another participant does not finish the task.
- A claim survives a runtime resume. Ending or cancelling its agent releases it.
- Flow roles use their run board; their claims survive handle rotation and release on role reassignment or run end.
- To find released work, list `state=open` without `after`: the insertion cursor does not track task updates.
- Board tasks do not complete the hub's delegated assignment. Workers still call `agenthub_agent_complete` when that assignment is done.

See [Boards](api.md#boards) for shared learnings, ratings and checkout-specific freshness.

## Headless permissions

Installing the MCP server registers its command. It does not grant tool approval, so an unattended worker may be unable to call the tools.

**Audit the grants.** This is read-only and runs no model.

```bash
node cli/agenthub.mjs mcp doctor --client codex --headless --cwd /path/to/project
node cli/agenthub.mjs mcp doctor --client claude-code --headless --cwd /path/to/project
```

Add `--json` for the per-tool assessment and source paths.

| Exit | Meaning |
| --- | --- |
| `0` | Connectivity checks passed and all 21 grants were found |
| `1` | A check failed, or a grant is missing or restricted |
| `2` | The audit is unknown or not applicable |

- The audit reads configuration files only. Managed policy and invocation flags can still change the real result.
- It reads your user files, plus project files from the nearest repository marker through `--cwd`, or only `--cwd` without a marker. Symlinks are resolved.
- It honours `CODEX_HOME` and `CLAUDE_CONFIG_DIR`.
- A configured project grant does not establish workspace trust.
- Malformed settings give `unknown`, without echoing their contents.
- It never writes anything.
- Claude desktop is not a headless worker runtime.

**The report with `--json`**

```json
{
  "headless": {
    "assessment": "needs-attention",
    "effectivePolicyVerified": false, "inferenceRun": false, "readOnly": true,
    "scope": "…", "cwd": "…",
    "sources": [{ "path": "…", "kind": "…", "state": "read", "reason": "…" }],
    "tools": [{ "name": "agenthub_agent_spawn", "permission": "missing", "source": null, "reason": "…", "nextAction": "…" }],
    "limitations": []
  }
}
```

`assessment` is `grants-configured`, `needs-attention`, `unknown` or `not-applicable`. `permission` is `grant`, `ask`, `deny`, `missing` or `unknown`.

**The 21 tools** are `agenthub_session_connect`, `agenthub_instruction_read`, `agenthub_agent_enroll`, `agenthub_agent_spawn`, `agenthub_agent_cancel`, `agenthub_agent_peers`, `agenthub_agent_send`, `agenthub_agent_receive`, `agenthub_agent_complete`, `agenthub_agent_acknowledge` and `agenthub_agent_status`, the four tools of [session collaboration](session-collaboration.md) and the six board tools below.

| Collaboration grant | Purpose |
| --- | --- |
| `agenthub_session_find` | Look for an existing conversation |
| `agenthub_session_assign` | Ask one for work |
| `agenthub_session_send` | Write to the other conversation of an assignment |
| `agenthub_session_release` | End an assignment |

A conversation that another one asks for work has nobody at its window to approve a call, so it needs these grants as a worker does.
A coordinator may ask another conversation this way. A worker may not look for or assign one (403 `worker_scope`), and no other conversation can assign a live worker (409 [`worker_conflict`](api.md#holds-and-refusals)): its coordinator reaches it with `agenthub_agent_send`.

| Board grant | Purpose |
| --- | --- |
| `agenthub_board_post` | Publish a post |
| `agenthub_board_list` | List a board |
| `agenthub_board_get` | Read one post |
| `agenthub_board_retract` | Retract your own post |
| `agenthub_board_claim` | Claim, release or finish a private task |
| `agenthub_board_rate` | Rate a shared post after reading it |

**Codex.** `codex exec` normally defaults to approval policy `never`, so without an applicable policy a worker needs explicit approval. Add to your Codex configuration:

```toml
[mcp_servers.agenthub.tools.agenthub_session_connect]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_instruction_read]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_agent_enroll]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_agent_spawn]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_agent_cancel]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_agent_peers]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_agent_send]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_agent_receive]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_agent_complete]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_agent_acknowledge]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_agent_status]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_session_find]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_session_assign]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_session_send]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_session_release]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_board_post]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_board_list]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_board_get]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_board_retract]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_board_claim]
approval_mode = "approve"
[mcp_servers.agenthub.tools.agenthub_board_rate]
approval_mode = "approve"
```

**Claude Code.** Workers default to `auto` permission mode, so a tool call can depend on its permission decision. For predictable unattended use, allow each tool in `permissions.allow` with the `mcp__agenthub__` prefix:

```json
{
  "permissions": {
    "allow": [
      "mcp__agenthub__agenthub_session_connect",
      "mcp__agenthub__agenthub_instruction_read",
      "mcp__agenthub__agenthub_agent_enroll",
      "mcp__agenthub__agenthub_agent_spawn",
      "mcp__agenthub__agenthub_agent_cancel",
      "mcp__agenthub__agenthub_agent_peers",
      "mcp__agenthub__agenthub_agent_send",
      "mcp__agenthub__agenthub_agent_receive",
      "mcp__agenthub__agenthub_agent_complete",
      "mcp__agenthub__agenthub_agent_acknowledge",
      "mcp__agenthub__agenthub_agent_status",
      "mcp__agenthub__agenthub_session_find",
      "mcp__agenthub__agenthub_session_assign",
      "mcp__agenthub__agenthub_session_send",
      "mcp__agenthub__agenthub_session_release",
      "mcp__agenthub__agenthub_board_post",
      "mcp__agenthub__agenthub_board_list",
      "mcp__agenthub__agenthub_board_get",
      "mcp__agenthub__agenthub_board_retract",
      "mcp__agenthub__agenthub_board_claim",
      "mcp__agenthub__agenthub_board_rate"
    ]
  }
}
```

These settings authorize the named operations, including worker launches. AgentHub still checks each handle and its scope.

## Limits

| Limit | Value |
| --- | --- |
| Concurrent workers per coordinator | 8, set with `AGENTHUB_AGENT_MAX_WORKERS`. Reserved and launching workers count. |
| Depth | One: a worker cannot spawn or enroll as a coordinator |
| Messages, prompts and results | 100,000 characters |
| Worker name | 80 characters |
| Claude budget | Up to `1000` USD per worker |
| Deployment | One hub process on one host |

- Over 40,000 bytes, the recipient gets an archive reference instead of inline text. `agenthub_agent_receive` has the whole text.
- A worker under the same OS account can read another agent's private configuration. The per-attempt credential limits what a stolen credential can do, and stopping the agent revokes it.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| No ticket in hook context | Hooks or the MCP server are missing, the session is ineligible, or it already has a live handle. Start a new user turn. |
| 409 `bootstrap_connected` | This coordinator already has a live handle. Reuse it, or have the owner reissue enrollment. |
| 409 `bootstrap_generation` | The session restarted, or its reported PID changed. Use the latest ticket. A generation change alone does not revoke a valid handle. |
| 410 `bootstrap_expired` | Start a new user turn for a fresh ticket. |
| 403 `bootstrap_ineligible` | Workers, helpers and flow roles cannot enroll themselves. |
| 400 `mcp_not_installed` | Run `node cli/agenthub.mjs mcp install --client <client>`. |
| 409 `limit` | Too many active workers. Wait for a result, cancel one, or raise the limit. |
| 409 `registration_pending` | The worker's first hook has not arrived. Connect again shortly. |
| 409 `task_closed` | A sibling message needs both tasks open. |
| 409 `delivery_mismatch` | Acknowledge with the exact text; `agenthub_agent_receive` returns it verbatim. |
| 403 `attempt_superseded` | A newer attempt replaced this one. Use its token. |
| 502 `launch_failed` | The runtime's binary could not start. Check that it is on the hub's PATH. |

## Launch controls and follow-up visibility

`agenthub_agent_spawn` accepts optional `effort`: `low`, `medium`, `high`, `xhigh`,
or Claude-only `max`. Claude receives `--effort`; Codex receives
`model_reasoning_effort`. Omission preserves the runtime default. Agent status
reports `requestedEffort`; this is the launch request, not runtime attestation.
Recovery of a managed worker retains its stored launch specification.

Agent status includes `oldestPendingAt` and `oldestPendingAgeMs` (null for an empty
inbox). These measure unacknowledged delivery age at the time of the response;
they do not promise interruption or prove when the model first read a message.

A completed task keeps its original result. `latestUpdate` identifies the most
recent non-dropped worker-to-coordinator message inserted after its completion
result delivery, with its text in detailed status. Delivery order, rather than
wall-clock timestamps, determines which report is newer. It is a follow-up
message, not a revised completion verdict.
Coordinators should inspect it before treating the original result as current.

Managed Claude launches provide lifecycle hooks and a mailbox, and mark their
exact runtime session with `AGENTHUB_MANAGED_HOOK_SESSION`. Updated installed
AgentHub hooks defer to those launch hooks for that session; unrelated hooks,
notifications and other runtime sessions remain enabled. After upgrading, run
`node install.mjs --claude` to refresh copied hook scripts and
`agenthub mcp install --client <client>` to refresh the bridge.
