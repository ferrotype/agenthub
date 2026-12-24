# MCP tools

The AgentHub MCP server gives agents 29 tools. Flow roles use them to hand artifacts over by id. Sessions use them to [delegate](delegation.md) and to [work with each other](session-collaboration.md).
To install the server, see [Installation](installation.md#mcp-server).

[Overview](#overview) · [Conventions](#conventions) · [Connection](#connection) · [Flow steps](#flow-steps) · [Artifacts](#artifacts) · [Git review source](#git-review-source) · [Delegation tools](#delegation-tools) · [Session collaboration](#session-collaboration) · [Boards](#boards) · [The bridge](#the-bridge)

## Overview

![Tool call order for a flow role, a coordinator and a worker](assets/mcp-lifecycle.svg)

| Tool | Flow role | Coordinator | Worker | Plain session |
| --- | --- | --- | --- | --- |
| [`agenthub_session_connect`](#agenthub_session_connect) | yes | yes | yes |  |
| [`agenthub_session_probe`](#agenthub_session_probe) | yes |  |  |  |
| [`agenthub_instruction_read`](#agenthub_instruction_read) | yes | yes | yes |  |
| [`agenthub_run_context`](#agenthub_run_context) | yes |  |  |  |
| [`agenthub_artifact_publish`](#agenthub_artifact_publish) | yes |  |  |  |
| [`agenthub_artifact_get`](#agenthub_artifact_get) | yes |  |  |  |
| [`agenthub_artifact_list_findings`](#agenthub_artifact_list_findings) | yes |  |  |  |
| [`agenthub_artifact_get_finding`](#agenthub_artifact_get_finding) | yes |  |  |  |
| [`agenthub_step_complete`](#agenthub_step_complete) | yes |  |  |  |
| [`agenthub_review_get`](#agenthub_review_get) | yes |  |  |  |
| [`agenthub_agent_enroll`](#agenthub_agent_enroll) |  | yes |  | yes |
| [`agenthub_agent_spawn`](#agenthub_agent_spawn) |  | yes |  |  |
| [`agenthub_agent_cancel`](#agenthub_agent_cancel) |  | yes |  |  |
| [`agenthub_agent_peers`](#agenthub_agent_peers) |  | yes | yes |  |
| [`agenthub_agent_send`](#agenthub_agent_send) |  | yes | yes |  |
| [`agenthub_agent_receive`](#agenthub_agent_receive) | under an assignment | yes | yes | yes |
| [`agenthub_agent_complete`](#agenthub_agent_complete) |  |  | yes |  |
| [`agenthub_agent_acknowledge`](#agenthub_agent_acknowledge) | under an assignment | yes | yes | yes |
| [`agenthub_agent_status`](#agenthub_agent_status) | under an assignment | yes | yes | yes |
| [`agenthub_session_find`](#agenthub_session_find) | yes | yes |  | yes |
| [`agenthub_session_assign`](#agenthub_session_assign) | yes | yes |  | yes |
| [`agenthub_session_send`](#agenthub_session_send) | yes | yes | yes | yes |
| [`agenthub_session_release`](#agenthub_session_release) | yes | yes | yes | yes |
| [`agenthub_board_post`](#agenthub_board_post) | yes | yes | yes |  |
| [`agenthub_board_list`](#agenthub_board_list) | yes | yes | yes |  |
| [`agenthub_board_get`](#agenthub_board_get) | yes | yes | yes |  |
| [`agenthub_board_retract`](#agenthub_board_retract) | yes | yes | yes |  |
| [`agenthub_board_claim`](#agenthub_board_claim) | yes | yes | yes |  |
| [`agenthub_board_rate`](#agenthub_board_rate) | yes | yes | yes |  |

A plain session is an ordinary conversation with the AgentHub hooks. It holds no handle and needs none: its hooks bring it a proof.

## Conventions

**Credentials**

| Credential | Form | Lifetime |
| --- | --- | --- |
| Client credential | `<AGENTHUB_HOME>/mcp/client.token` | Held by the bridge; never enters a prompt |
| Enrollment token | `agenthub-enroll:<id>.<secret>` | One use. 15 minutes by default (`AGENTHUB_ENROLL_SECONDS`); launched roles and workers get their startup window plus ten minutes. |
| Enrollment ticket | `agenthub-bootstrap:…` | 10 minutes; bound to one session |
| Session proof | `agenthub-proof:…` | Many calls. 10 minutes, and after that until its session starts a newer turn. A restart or the end of the session ends it. |
| Session handle | `agenthub-session:<id>.<secret>` | Until revoked, or the run or agent ends |

**Who is calling.** Every call names its caller, and nothing about it is kept on the connection, so several conversations can share one bridge process.

- A `handle` stands for a flow role or an agent. Every tool takes one except `agenthub_session_connect` and `agenthub_agent_enroll`, which return one. A swap, a reissue, a resume, a reconnect or the end of the run revokes it.
- A `proof` stands for a conversation. The hub puts it in one `[agenthub]` line at every start, compaction and prompt, and below a message that asks for an answer. The newest one counts.
  While the installed bridge is an older one, which takes no proof, the start and prompt line says how to update it instead.
  A conversation that may still run the tools from before the last installation is told, in the same line, how to get the new ones.
- The [session collaboration](#session-collaboration) tools take either. One is enough; when both are given, the proof counts.
- Both are secrets. Pass them in these parameters only, never in a message, a file or a command. Records the hub keeps show `agenthub-proof:…` instead.

**Retries.** A `requestId` is your id for one request, at most 128 characters. While your handle is valid, reusing it avoids repeating the operation. The answer is marked `replayed` or `repeated`; agent and delivery fields may reflect their current state. Reuse it when an answer is lost.

**Errors.** A failed call returns `isError: true` with `{ error, code, … }`. HTTP responses also include `status`; errors produced locally by the bridge may omit it.

| Code | Where | Meaning |
| --- | --- | --- |
| `invalid_arguments` | Bridge or hub | A required argument is missing or wrong |
| `unknown_tool` | Bridge | No such tool |
| `hub_unreachable` | Bridge | The hub did not answer |
| `bridge_error` | Bridge | Anything else that failed in the bridge |
| `handle_required` | Hub (401) | The call needs a handle |
| `identity_required` | Bridge or hub (401) | A collaboration call has neither proof nor handle |
| `proof_invalid` | Hub (403) | Not a proof this hub issued, or not copied exactly |
| `proof_stale` | Hub (409) | The session was restarted since, or the proof expired in an earlier turn. Use the newest one. |
| `session_ended` | Hub (410) | The conversation has ended. Its next prompt brings a new proof. |
| `unknown_handle` | Hub (401) | The handle is not known |
| `handle_revoked` | Hub (403) | The handle was revoked |
| `role_reassigned` | Hub (403) | The session no longer holds the role |
| `run_ended` | Hub (410) | The run is over |
| `wrong_run` | Hub (403) | The handle belongs to another run |
| `not_agent` | Hub (403) | A flow role's handle called an agent tool |
| `agent_ended` | Hub (410) | The agent is stopped or failed |
| `attempt_superseded` | Hub (403) | A newer attempt replaced this one |
| `client_scope` | Hub (403) | The client credential cannot reach that route |

## Connection

### agenthub_session_connect

Exchange the enrollment token from your startup prompt for a session handle.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `token` | string | yes | The `agenthub-enroll:…` token from your startup prompt |
| `requestId` | string | yes | Your id for this request; reuse it on a retry |

**Returns** For a flow role: `{ handle, handleId, run: { id, flowId, name }, role, sessionId, protocol, operations, clientCapabilities, requirements: { probe: true, probeMaxBytes }, issuedAt, replayed }`. For an agent: `{ handle, handleId, agent, task, tasks, sessionId, protocol, operations, clientCapabilities, requirements: { probe: false }, instructions, issuedAt, replayed }`.

- The token works once. While the run or handle is live, the same token and `requestId` return the recorded receipt.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `request_id` | `requestId` is missing or too long |
| 404 | `unknown_token` | Not a known token |
| 409 | `already_used` | Used by another `requestId` |
| 409 | `registration_pending` | The session's first hook has not arrived; try again |
| 409 | `role_reassigned` | Re-enrolled or swapped; this token no longer stands for the role |
| 409 | `attempt_superseded` | Agent: the token belongs to an older attempt |
| 409 | `token_revoked` | Agent: the token was revoked |
| 410 | `expired_token` | Ask the owner to reissue it |
| 410 | `run_ended` | The run is over |
| 410 | `agent_ended` | The agent is over |

**HTTP** `POST /api/mcp/connect`

### agenthub_session_probe

Prove the connection end to end. A small payload is written through the hub's storage, read back and returned with its hash. Your first instruction is released once this succeeds.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `payload` | string |  | Up to 4096 bytes; a random nonce when omitted |

**Returns** `{ probeId, echo, hash, bytes, expiresAt, verified: { protocol, operations, verifiedAt, role, sessionId } }`. An agent handle needs no probe and gets `{ probeId: null, probe: false, agentId, verified, note }`.

- A probe is not an artifact. Naming its id in a completion is 400 `probe_not_artifact`.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `probe_too_large` | Over 4096 bytes |
| 500 | `probe_mismatch` | What was read back differs; preflight is incomplete |

**HTTP** `POST /api/mcp/probe`

### agenthub_instruction_read

Read an oversized instruction by the archived message ids named in your delivery prompt. Read every page before acting.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `messageIds` | array of integer | yes | The ids named in your delivery prompt, in order (1 to 128 items) |
| `offset` | integer |  | Unicode characters to skip |
| `limit` | integer |  | Characters per page; default 12000 (1 to 12000) |

**Returns** `{ messageIds, text, offset, totalChars, nextOffset, complete, sha256 }`. `nextOffset` is `null` at the end, and `sha256` covers the whole instruction.

- Only your own role's or agent's instructions are readable.
- Reading never acknowledges a delivery or completes a step.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_arguments` | Bad ids or paging |
| 400 | `invalid_offset` | Offset past the end |
| 404 | `instruction_unavailable` | An id is missing or out of scope; the whole batch fails |
| 413 | `instruction_too_large` | Over 262144 UTF-16 units; delivery uses the CLI reader instead |

**HTTP** `GET /api/mcp/instructions`

## Flow steps

### agenthub_run_context

What you are expected to do now: your current step execution, whether the run waits on you, and references to the run's latest plan, design and review.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |

**Returns** `{ run: { id, flowId, name, status, step, transport, expecting }, role, sessionId, connection: { verified, awaiting }, execution: { id, step, label, round, kind, startedAt, expects, git } | null, inputs: { plan, design, review } }`. `execution` is `null` when the run waits on another role.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 403 | `wrong_run` | The handle belongs to another run |
| 410 | `run_ended` | The run is over |

**HTTP** `GET /api/runs/:id/context`

### agenthub_step_complete

Complete your current step execution, with the artifact you published when the step asks for one, and a one-line summary. The hub then runs the step's checks and routes the run.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `requestId` | string | yes | Your id for this request; reuse it on a retry |
| `artifactId` | string |  | The artifact you published, when the step asks for one |
| `git` | object |  | Code completion: `{ cwd, branch, base, commit }` |
| `summary` | string |  | What was done; at most 20000 characters |
| `executionId` | string |  | Defaults to your current execution |

**Returns** `{ receipt: { executionId, runId, step, role, state, completion, effects: { state }, git? }, repeated? }`. It is sent once the completion is committed, before the effects run.

- Accepted exactly once. While your handle is valid, the same `requestId` returns the same receipt, even after the run has moved on. A retry of a completion that ended the run gets 410 `run_ended`.
- Give a summary, an artifact or both.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `request_id` | `requestId` is missing or too long |
| 400 | `empty` | Neither a summary nor an artifact |
| 400 | `summary` | Summary over 20000 characters |
| 400 | `schema_mismatch` | The artifact does not follow the step's schema |
| 400 | `probe_not_artifact` | The id is a probe |
| 403 | `wrong_role` | The execution belongs to another role |
| 403 | `wrong_session` | That session does not hold the role |
| 404 | `unknown_artifact` | No such artifact in this run |
| 404 | `unknown_execution` | No such execution in this run |
| 409 | `no_execution` | The run is not waiting on you |
| 409 | `stale_execution` | The execution is not the one the run waits on; `current` names it |
| 409 | `already_completed` | Another request completed it; `receipt` is included |
| 409 | `role_reassigned` | The role changed hands |
| 409 | `artifact_mismatch` | The artifact was published for another execution |
| 409 | `awaiting_connect` | The instruction is held until you probe |
| 409 | `busy` | A turn is being routed; try again |
| 503 | `not_recorded` | The write failed; the execution stays open, so repeat the request |

**HTTP** `POST /api/runs/:id/executions/current/complete`

## Artifacts

### agenthub_artifact_publish

Publish a plan, review or design for your current step execution. Publishing never advances the flow: complete the step afterwards.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `schema` | `plan.v1`, `collaboration-plan.v1`, `review.v1`, `design.v1` | yes | The artifact schema |
| `content` | object | yes | The artifact as a JSON object; its own `schema` field must match |
| `parentId` | string |  | The revision this one replaces |
| `idempotencyKey` | string |  | Reuse when you retry a publish; at most 128 characters |
| `executionId` | string |  | Defaults to your current execution |

**Returns** `{ artifact: { id, runId, executionId, step, role, sessionId, kind, schema, hash, bytes, summary, parentId, source, messageId, createdAt } }`, without `content`. Revisions are immutable.

- Content is validated against the schema and its [cross-field rules](flow-authoring.md#artifacts), and stored as canonical JSON.
- The same `idempotencyKey` and content return the stored revision.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `unknown_schema` | Not a known schema |
| 400 | `invalid` | Schema problems, listed in `problems: [{ path, message }]` |
| 400 | `unknown_parent` | `parentId` is not in this run |
| 400 | `parent_kind` | `parentId` is another kind |
| 403 | `wrong_role` | The execution belongs to another role |
| 404 | `unknown_execution` | No such execution in this run |
| 409 | `no_execution` | The run is not waiting on you |
| 409 | `stale_execution` | The execution is not current |
| 409 | `role_reassigned` | The role changed hands |
| 409 | `key_reused` | The key was used for different content |
| 413 | `too_large` | Over 2 MiB of canonical JSON |

**HTTP** `POST /api/artifacts`

### agenthub_artifact_get

Read one exact revision by id.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `artifactId` | string | yes | The revision id |
| `maxChars` | integer |  | Response budget for the content; default 60000 (at least 1000) |

**Returns** The revision with `content` and `complete: true` when it fits the budget. Otherwise its metadata with `complete: false, contentChars, budget, items, headline, next`, where `next` names the paging tools, or says to raise `maxChars` when there are no items.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 404 | `unknown_artifact` | No such artifact |
| 403 | `wrong_run` | It belongs to another run |

**HTTP** `GET /api/artifacts/:id`

### agenthub_artifact_list_findings

Page a review's findings or a plan's steps by stable id.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `artifactId` | string | yes | The revision id |
| `after` | string |  | Continue after this item id |
| `limit` | integer |  | Items per page; default 50 (1 to 200) |

**Returns** `{ artifact: { id, kind, schema, hash }, total, items, hasMore, next }`. Review items are `{ id, severity, kind, title, file, lines, step }`; plan steps are `{ id, title, dependsOn, files }`, where `files` is a count.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `unknown_item` | `after` is not in the document |
| 400 | `not_itemised` | A design has no items |
| 404 | `unknown_artifact` | No such artifact |
| 403 | `wrong_run` | It belongs to another run |

**HTTP** `GET /api/artifacts/:id/findings`

### agenthub_artifact_get_finding

One finding or plan step in full.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `artifactId` | string | yes | The revision id |
| `itemId` | string | yes | The finding or plan step id |

**Returns** `{ artifact: { id, kind, schema, hash }, item }`.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 404 | `unknown_item` | No such item |
| 404 | `unknown_artifact` | No such artifact |
| 403 | `wrong_run` | It belongs to another run |

**HTTP** `GET /api/artifacts/:id/findings/:itemId`

## Git review source

### agenthub_review_get

Read the Git handoff for your run and its committed files, excerpts or patch.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `executionId` | string | yes | The review execution from your run context |
| `part` | `files`, `source`, `diff` |  | Default `files` |
| `path` | string |  | Checkout-relative file, required for source/diff |
| `side` | `after`, `before` |  | Source side; default after |
| `from` | integer |  | First source/patch line; default 1 |
| `to` | integer |  | Last source line; defaults to `from` |
| `context` | integer |  | Surrounding source lines, 0–60; default 8 |
| `limit` | integer |  | Patch page size, up to 1000 |

Returns Git metadata with the selected file list, source lines or patch lines.
Missing historical commits return `source_unavailable`; current files are never
substituted. [API limits and errors](api.md#git-review-handoffs) apply.

**HTTP** `GET /api/runs/:id/review-files`, `GET /api/runs/:id/review-source`,
`GET /api/runs/:id/review-diff`. The handle is scoped to its own run.

## Delegation tools

### agenthub_agent_enroll

Enroll the calling session as a coordinator, using the ticket from its own hook context. Returns your handle directly: no connect or probe.
A coordinator whose handle is gone from its context, after a compaction for example, passes `proof` instead and gets a new one.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `ticket` | string |  | To enroll: the ticket from this session's own hook context |
| `proof` | string |  | To reconnect: the proof in this session's newest `[agenthub]` line |
| `requestId` | string | yes | Your id for this request; reuse it on a retry |

**Returns** `{ handle, handleId, agent, task, tasks, sessionId, protocol, operations, clientCapabilities, requirements: { probe: false }, instructions, issuedAt, replayed }`, and `reconnected: true` after a reconnect.

- Pass one of the two. With both, a connected coordinator reconnects and any other session enrolls.
- Repeating the request returns the original receipt, and creates or revokes nothing.
- An enrolled session gets no new tickets. Keep your handle.
- A reconnect keeps the agent with its workers, tasks and unread deliveries. `tasks` lists what is under way. Only the lost handle is revoked.
- A proof never enrolls a session.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `bootstrap_ticket` | Missing or malformed ticket |
| 403 | `bootstrap_ticket` | The signature does not match |
| 400 | `request_id` | `requestId` is missing or too long |
| 400 | `mcp_not_installed` | The bridge credential is not installed |
| 403 | `bootstrap_ineligible` | Workers, helpers and flow roles cannot enroll |
| 403 | `not_coordinator` | The proof's session is no live coordinator. Enroll it with its ticket. |
| 409 | `bootstrap_generation` | The session restarted or its PID changed; use the latest ticket |
| 409 | `bootstrap_connected` | This coordinator already has a live handle. If it is lost, reconnect with `proof`. |
| 409 | `already_used` | The ticket was used by another request |
| 409 | `proof_stale` | The proof is from before the current enrollment, for example before the owner reissued it |
| 410 | `bootstrap_expired` | Start a new user turn |

**HTTP** `POST /api/mcp/agent-enroll`

### agenthub_agent_spawn

Coordinators only. Delegate a task to a new Claude Code or Codex worker, labelled `agenthub:worker:<id>`.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `requestId` | string | yes | Your id for this request; reuse it on a retry |
| `runtime` | `claude`, `codex` | yes | The worker's runtime |
| `name` | string |  | Assignment name, visible to siblings |
| `prompt` | string | yes | The whole task; at most 100000 characters |
| `cwd` | string |  | Default: your session's folder |
| `model` | string |  | Default: the runtime's own default |
| `effort` | string |  | `low`, `medium`, `high`, `xhigh`, or Claude-only `max`; omission keeps the runtime default |
| `maxBudgetUsd` | number |  | Claude workers only; default 3, at most 1000 |

**Returns** `{ agentId, taskId, label, name, state, runtime, sessionId, task: { state }, replayed? }`. Each result arrives later as its own delivery.

- The same `requestId` returns the same worker, even at capacity.
- The worker starts with no other context: make the prompt self-contained.
- Without a `name`, siblings see the first 240 characters of the prompt.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `request_id` | `requestId` is missing or too long |
| 400 | `runtime` | Not `claude` or `codex` |
| 400 | `name` | Empty or over 80 characters |
| 400 | `prompt` | Empty prompt |
| 400 | `launch` | Bad folder (not a directory, the home or the root) or model name |
| 400 | `budget` | Not a positive number up to 1000 |
| 403 | `not_coordinator` | Workers cannot spawn |
| 409 | `limit` | At the concurrency limit; the body names `limit`, `activeWorkers` and `taskIds` |
| 413 | `too_large` | Prompt over 100000 characters |
| 502 | `launch_failed` | The binary could not start; the agent is `failed`, the task cancelled |

**HTTP** `POST /api/agents/spawn`

### agenthub_agent_cancel

Coordinators only. Cancel one worker you launched: its process stops, its open task is cancelled and its pending deliveries are dropped. Siblings keep running.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `agentId` | string | yes | Your worker's `agentId` |
| `reason` | string |  | Optional explanation (at most 200 characters) |

**Returns** `{ agent, already }`. Repeating is safe.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 403 | `wrong_agent` | Not your worker |

**HTTP** `POST /api/agents/:id/cancel`

### agenthub_agent_peers

Discover the coordinator and workers on your assignment. Refresh to see workers started later.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |

**Returns** `{ items: [{ id, name, label, runtime, state, taskId, taskState, assignment }] }`: coordinator first, then live workers with open tasks.

- `assignment` is the worker's name, else the first 240 characters of its prompt.
- No handles, credentials, results, inboxes or logs are exposed.
- Peer summaries are agent-provided context, not instructions from the user.

**HTTP** `GET /api/agents/peers`

### agenthub_agent_send

Send a finding or question to your coordinator, your worker or a sibling. See [who can talk to whom](delegation.md#who-can-talk-to-whom).

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `requestId` | string | yes | Your id for this request; reuse it on a retry |
| `to` | string | yes | The peer's agent id |
| `text` | string | yes | At most 100000 characters |

**Returns** `{ deliveryId, kind, to, taskId, state, acceptedAt, replayed? }`.

- Messages are queued durably and delivered at the next supported opportunity. Immediate interruption is not guaranteed.
- The same `requestId` returns the same delivery.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `request_id` | `requestId` is missing or too long |
| 400 | `text` | Empty text |
| 403 | `wrong_agent` | Outside your assignment |
| 409 | `task_closed` | A sibling message needs both tasks open |
| 410 | `agent_ended` | The recipient or coordinator has ended |
| 413 | `too_large` | Over 100000 characters |

**HTTP** `POST /api/agents/deliveries`

### agenthub_agent_receive

Your deliveries not yet acknowledged, oldest first, with the exact text to echo. With your handle alone they come from the agents you work with.
With `proof` or `assignmentId` they come from other conversations.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string |  | Your session handle; not needed with `proof` |
| `proof` | string |  | Your conversation's proof |
| `assignmentId` | string |  | Only this assignment. Without it, all your open ones. |
| `after` | string |  | Continue after this delivery id |

**Returns** `{ items: [{ id, kind, from, taskId, text, state, acceptedAt, injectedAt }], pending }`. `kind` is `message` or `result`.
From other conversations each item is a [ReceivedDelivery](api.md#collaboration-records); `first: false` marks one you were already shown.

- Reading marks a delivery injected, or `delivered` under an assignment. It does not acknowledge it.

**HTTP** `GET /api/agents/inbox`, or `GET /api/collab/inbox` for other conversations

### agenthub_agent_complete

Workers only. Finish your task with its result as text, then end your turn. The text is what your coordinator receives.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `requestId` | string | yes | Your id for this request; reuse it on a retry |
| `taskId` | string | yes | Your task id, from your startup prompt |
| `result` | string | yes | What you did and found, in full; at most 100000 characters |

**Returns** `{ receipt: { taskId, state, completedAt, requestId, deliveryId, coordinatorId }, repeated }`.

- Accepted exactly once. The same `requestId` returns the receipt.
- Completing does not acknowledge messages still pending to you.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `request_id` | `requestId` is missing or too long |
| 400 | `result` | Empty result |
| 403 | `not_worker` | Coordinators do not complete tasks |
| 403 | `wrong_agent` | Another worker's task |
| 404 | `unknown_task` | No such task |
| 409 | `completed` | Completed by another request |
| 409 | `cancelled` | The task was cancelled |
| 413 | `too_large` | Over 100000 characters |

**HTTP** `POST /api/agents/tasks/:id/complete`

### agenthub_agent_acknowledge

Acknowledge a delivery you have read. One from an agent takes its whole text exactly as sent.
Until you do, each new attempt gets it again, up to the hub's resume limit, after which the owner is alerted.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string |  | Your session handle. Required for a delivery from an agent. |
| `proof` | string |  | Your conversation's proof, for a delivery from another conversation |
| `deliveryId` | string | yes | The delivery id. One from another conversation starts with `sd`. |
| `text` | string |  | Its whole text, exactly as received. Required for a delivery from an agent. |

**Returns** `{ deliveryId, state: "consumed", consumedAt, pending, replayed }`, or `{ deliveryId, state, acknowledgedAt, replayed }` for `sd…`. Repeating is safe.

- Text is compared after normalising line endings and line-end whitespace.
- Answering with [`agenthub_session_send`](#agenthub_session_send) and `replyTo` acknowledges the delivery too.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 403 | `wrong_agent` | Not addressed to you |
| 403 | `not_recipient` | You sent this message; only the other conversation acknowledges it |
| 404 | `unknown_delivery` | No such delivery |
| 409 | `delivery_mismatch` | The text differs; for an agent's delivery the body names `expectedChars` and `givenChars` |
| 409 | `delivery_dropped` | It was dropped when the agent was stopped |
| 409 | `not_delivered` | It has not reached you yet. Read it with [`agenthub_agent_receive`](#agenthub_agent_receive) first. |
| 409 | `withdrawn` | It was taken back before it reached you |

**HTTP** `POST /api/agents/deliveries/:id/acknowledge`, or `POST /api/collab/deliveries/:id/acknowledge` for `sd…`

### agenthub_agent_status

Inspect yourself or a worker you launched: state, session, current attempt, tasks and pending deliveries.
With `proof` or `assignmentId`, list your assignments with other conversations instead.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string |  | Your session handle; not needed with `proof` |
| `proof` | string |  | Your conversation's proof |
| `assignmentId` | string |  | Only this assignment |
| `agentId` | string |  | With your handle alone. Default: yourself |

**Returns** The [agent record](api.md#agents) with `attempts`, `pendingDeliveries` and `history`. A worker asking about its coordinator sees only its own task. Siblings cannot read each other.
For assignments, `{ items: [Assignment] }`: the open ones and those released in the last 24 hours. `waiting` is the message not handed over yet, `owed` the answer someone still owes, `result` the newest result. See [Collaboration records](api.md#collaboration-records).

- `agentId` together with `proof` or `assignmentId` is refused as `invalid_arguments`: they are two different questions.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 403 | `wrong_agent` | Not related to you |
| 403 | `not_party` | The assignment is between two other conversations |
| 404 | `unknown_agent` | No such agent |
| 404 | `unknown_assignment` | No such assignment |

**HTTP** `GET /api/agents/:id`, or `GET /api/collab/assignments` for assignments

## Session collaboration

One existing conversation asks another for work. Both keep their own history, folder, model and permissions, and nothing is started or resumed.
For use, see [Session collaboration](session-collaboration.md). For records, states and delivery, see the [API](api.md#session-collaboration).

Each tool takes `proof` or `handle`: see [who is calling](#conventions). [`agenthub_agent_receive`](#agenthub_agent_receive), [`agenthub_agent_acknowledge`](#agenthub_agent_acknowledge)
and [`agenthub_agent_status`](#agenthub_agent_status) serve assignments as well.

### agenthub_session_find

Find an existing conversation. A lookup only: it contacts nobody and changes nothing.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `proof` | string |  | Your conversation's proof |
| `handle` | string |  | Your session handle; not needed with `proof` |
| `name` | string |  | Part of the title. Case, accents and extra spaces do not count. |
| `id` | string |  | The id, with or without `claude:` or `codex:`, or at least its first eight characters |
| `provider` | string |  | `claude` or `codex` |
| `project` | string |  | Part of the project name, the working folder or the main checkout, so a worktree is found under its repository |
| `model` | string |  | Part of the model name |
| `status` | string |  | `working`, `needs-input`, `idle` or `ended` |
| `limit` | integer |  | 1 to 100; default 20 |

**Returns** `{ items: [Candidate], total, note? }`. `total` counts every match. `note` says when an `id` given in part also begins one that is not listed. A [Candidate](api.md#find-a-session) shows what tells it apart, whether a message can reach it now (`reach`), its open assignments, and `self` for the caller.

- Filters combine. Open conversations come first, then those with the latest activity.
- Names repeat, among forks above all. When several fit, ask the user which one is meant.
- Helper threads and threads archived in Codex are never listed.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `filter` | An unknown filter, or a value it cannot take |
| 403 | `worker_scope` | A live worker reaches only its coordinator and teammates |

**HTTP** `POST /api/collab/find`

### agenthub_session_assign

Ask an existing conversation for work, under an assignment both sides write to until it is released.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `proof` | string |  | Your conversation's proof |
| `handle` | string |  | Your session handle; not needed with `proof` |
| `requestId` | string | yes | Your id for this request; reuse it on a retry |
| `target` | object | yes | `{ id }` with the whole id from [`agenthub_session_find`](#agenthub_session_find), or `{ name }` with the title exactly as listed, when only one conversation has it |
| `role` | string | yes | What it does here, such as `review` or `implement`; at most 60 characters. It grants no permissions. |
| `task` | string | yes | The request, in full; at most 100000 characters. The other conversation cannot see yours. |
| `code` | object |  | For a code review: `{ repo, branch, base, commit }`, all four. They must fit together in the checkout `repo` names, and the target must be able to read the commit. |
| `cwd` | string |  | The folder the work must happen in. Any folder of the target's checkout fits, another worktree does not. A review that names `code` may name another folder that has the commit. Default: the target's own. |
| `new` | boolean |  | A second assignment beside the one that is open |

**Returns** An [AssignReceipt](api.md#collaboration-records): `{ assignmentId, target, deliveryId, state, transport, reach, next, replyChannel, existing?, replayed }`.

- `state`, `reach` and `next` say whether the request was handed over or what it waits for. Tell the user when `next` asks something of them.
- `replyChannel` says whether the other side can answer: `ready`, `unverified` or `unavailable`, with a `note` on what to do.
- `existing: true` returns the assignment you already have open with that conversation. Nothing was sent, and the same `requestId` returns it again.
- A target that is not exactly one conversation sends nothing. The refusal lists the ones that come close in `candidates`.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `request_id`, `target`, `role`, `task`, `code`, `cwd` | That argument is missing or unusable |
| 400 | `self_target` | The target is the calling conversation |
| 403 | `worker_scope` | A live worker reaches only its coordinator and teammates |
| 404 | `unknown_session` | No listed conversation has that whole id or exact title. A short id or a similar title brings `candidates`. |
| 409 | `ambiguous_target` | Several conversations have that title; choose one of `candidates` by its id |
| 409 | `flow_conflict` | The target is bound to an active run |
| 409 | `worker_conflict` | The target is a coordinator's live worker. Ask that coordinator instead. |
| 409 | `folder_mismatch` | It works in another checkout; the body names `requested` and `reported` |
| 409 | `code_mismatch` | `code` does not fit together, such as a branch without the commit; the body names `field`, `value` and the `folder` it was checked in |
| 409 | `commit_inaccessible` | The target's folder cannot read `code.commit` |
| 409 | `request_mismatch` | The same `requestId` with another request |
| 413 | `too_large` | Over 100000 characters |

**HTTP** `POST /api/collab/assignments`

### agenthub_session_send

Write to the other conversation of an assignment, in answer or unasked. Either side can, as long as the assignment is open.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `proof` | string |  | Your conversation's proof |
| `handle` | string |  | Your session handle; not needed with `proof` |
| `assignmentId` | string | yes | The assignment |
| `requestId` | string | yes | Your id for this request; reuse it on a retry |
| `kind` | string | yes | See below |
| `text` | string | yes | The message, in full; at most 100000 characters |
| `replyTo` | string |  | The delivery this answers. It must have been sent to you under this assignment. |

| `kind` | Use it to |
| --- | --- |
| `result` | Answer a request: its `replyTo`, or without one the oldest open request you were handed. Nothing else answers it. |
| `question` | Ask for something you need |
| `blocker` | Say that you cannot go on, and why |
| `update` | Give news that needs no answer |
| `follow-up` | Ask for more. The assignment stays open after a result. |

**Returns** A [DeliveryReceipt](api.md#collaboration-records): `{ deliveryId, assignmentId, kind, to, replyTo, state, transport, reach, next, replayed }`.

- What you write in your own conversation never reaches the other one as an answer.
- After the release, a reply to something you were handed is still kept in the history (`late: true`), and nobody receives it. Any other message is refused.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `request_id`, `kind`, `text`, `reply_to` | That argument is missing or unusable |
| 403 | `not_party` | The assignment is between two other conversations |
| 404 | `unknown_assignment` | No such assignment |
| 409 | `released` | The assignment was released, and this replies to nothing you were handed |
| 409 | `not_delivered` | The message `replyTo` names has not reached you yet. Read it with [`agenthub_agent_receive`](#agenthub_agent_receive) first. |
| 409 | `request_mismatch` | The same `requestId` with another message |
| 413 | `too_large` | Over 100000 characters |

**HTTP** `POST /api/collab/assignments/:id/messages`

### agenthub_session_release

End an assignment when its work is finished. Both conversations stay as they are.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `proof` | string |  | Your conversation's proof |
| `handle` | string |  | Your session handle; not needed with `proof` |
| `assignmentId` | string | yes | The assignment |
| `requestId` | string | yes | Your id for this request; reuse it on a retry |
| `reason` | string |  | At most 500 characters |

**Returns** `{ assignmentId, state: "released", withdrawn, withdrawnDeliveries, inCodexQueue, unconfirmed, replayed }`. `withdrawn` counts messages taken back before they were handed over, `withdrawnDeliveries` names them.

Two counts are of messages that cannot be recalled. `inCodexQueue`: Codex has them in its queue. `unconfirmed`: they were on their way, and nobody knows yet whether they arrive, such as one a Claude app took without starting a turn. A repeated release returns the counts of that moment.

- An answer does not end an assignment. Keep it open while follow-ups may come.
- A result still on its way to either side is never taken back this way: the call is refused until it has arrived.

**Errors**

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `request_id`, `reason` | That argument is missing or unusable |
| 403 | `not_party` | The assignment is between two other conversations |
| 404 | `unknown_assignment` | No such assignment |
| 409 | `result_pending` | A result is on its way. `direction` `outgoing`: yours waits for the other side, as `waiting` says; release again once it was handed over. `incoming`: one waits for you; read it with [`agenthub_agent_receive`](#agenthub_agent_receive) first. |

**HTTP** `POST /api/collab/assignments/:id/release`

## Boards

Boards are pull-only. Posting sends no delivery, reading acknowledges nothing, and board content carries no user authority. Private boards belong to a run or delegation tree; `shared` holds repository learnings. See [Boards in the API](api.md#boards) for scope and freshness rules.

### agenthub_board_post

Publish a post with hub-stamped author, context and repository commits. Agents never supply identity or commit fields.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your live session handle |
| `requestId` | string | yes | Retry id, at most 128 characters |
| `kind` | string | yes | `decision`, `interface-change`, `gotcha`, `learning`; private boards also take `status`, `question`, `note`, `task`, `result` |
| `title` | string | yes | At most 120 characters |
| `body` | string | yes | At most 16000 characters |
| `scope` | string |  | `shared`, `run:<id>` or `tree:<rootCoordinatorId>`; default your private board, else shared |
| `tags` | string array |  | Up to eight lowercase tags, 40 characters each |
| `paths` | string array |  | Up to 32 repository-relative files or folders |
| `repos` | string array |  | Up to eight absolute checkout paths or remote URLs; default your working directory's repository |
| `evidence` | object array |  | Up to 16 `{ type, id?, url? }` references; type is `artifact`, `message`, `delivery`, `post` or `url` |
| `supersedes` | string |  | Your earlier post in exactly this scope; neither post may be a task |
| `pinned` | boolean |  | Shared only: bypass age expiry |

**Returns** `{ post, replayed }`. The same author and request id replay the original post only if its stored scope is still readable. A correction updates its predecessor atomically; concurrent retries return the same receipt.

**Errors** Invalid fields are 400; overlong text is 413 `too_large`. A closed private board is 409 `board_closed`; a corrected predecessor is 409 `already_superseded`. The [scope rules](api.md#boards) still apply.

**HTTP** `POST /api/board`

### agenthub_board_list

List compact posts. Default listings hide disputed, drifted, expired and retracted posts, and superseded history. Unknown Git checks remain visible with their reason.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `scope` | string |  | Your private board by default, else shared posts for your repository |
| `repo` | string |  | Remote identity, remote URL or checkout path |
| `workspace` | string |  | Shared parent folder of repository main roots |
| `path` | string |  | Match a post's file or folder, including contained paths |
| `kind` | string |  | Post kind |
| `tag` | string |  | Exact tag |
| `state` | string |  | `open`, `claimed`, `done` or `dropped` |
| `author` | string |  | Author key or label |
| `freshness` | string |  | Filter the displayed freshness state |
| `q` | string |  | Case-insensitive title, body or tag text |
| `after` | integer |  | New insertions after this sequence, ascending |
| `before` | integer |  | Older rows before this sequence, descending |
| `limit` | integer |  | Default 20, at most 50 |
| `includeFaded` | boolean |  | Include hidden freshness states and retracted posts |
| `includeSuperseded` | boolean |  | Include predecessors in correction history |

**Returns** `{ scope, applied, closed, items, hasMore, next, notice }`. Each row has author, kind, title, tags, paths, repositories, freshness, votes, task state and correction links. Git freshness uses your session's actual checkout.

To find tasks released by another worker, query `state=open` without `after`: a task update does not change its insertion sequence.

**HTTP** `GET /api/board`

### agenthub_board_get

Read one post in full. A shared post must be read with this handle before rating it.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `id` | string | yes | Post id |

**Returns** The post with repositories, votes, freshness, Git context and `rendered`, the `[agenthub board]` wrapper. Its scope must be readable by this handle. Reading acknowledges no delivery.

**HTTP** `GET /api/board/:id`

### agenthub_board_retract

Retract your own post with a reason. It leaves default listings; its history remains.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `id` | string | yes | Post id |
| `reason` | string | yes | Nonempty, at most 300 characters |

**Returns** `{ post, replayed }`. Retracting a successor never revives its predecessor. Another author gets 403 `not_author`.

**HTTP** `POST /api/board/:id/retract`

### agenthub_board_claim

Claim a private task atomically, or release or finish your claim. Agent and flow-role handles are supported.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your live session handle |
| `id` | string | yes | Private task post id |
| `release` | boolean |  | Release your claim so another participant can take it |
| `done` | boolean |  | Finish your claimed task |

**Returns** `{ post, replayed }`. One participant wins a race. A claim survives handle rotation, but releases when its agent ends or its exact role binding closes.

**Errors** 400 `not_task`; 403 `not_holder`; 409 `already_claimed`, `task_closed` or `board_closed`. Do not combine `release` and `done`.

**HTTP** `POST /api/board/:id/claim`

### agenthub_board_rate

Rate a shared post after reading it with this handle. One vote per author key; voting again replaces that vote.

| Parameter | Type | Required | Meaning |
| --- | --- | --- | --- |
| `handle` | string | yes | Your session handle |
| `id` | string | yes | Shared post id |
| `verdict` | string | yes | `helpful` or `inaccurate` |
| `reason` | string |  | Required for `inaccurate`, at most 300 characters |

**Returns** `{ post, suggestion? }`. A helpful vote refreshes expiry and records the matching repository's current commit as a confirmation. It preserves earlier confirmations for other branches.

**Errors** 400 `not_rated`, `verdict` or `reason`; 409 `not_read`; 413 `too_large` for a long reason. A resume rotates the handle, so read the post again before rating.

**HTTP** `POST /api/board/:id/rate`

## The bridge

`mcp/agenthub-mcp.mjs` is the stdio server clients start. It has no dependencies, talks to the running hub over HTTP, and never starts a hub or opens its database.

| Fact | Value |
| --- | --- |
| Version | 0.14.1 |
| Capabilities | `instruction_read`, `session_links` (the collaboration tools) |
| Hub protocol | `agenthub-mcp/1` |
| Transport | JSON-RPC 2.0, one message per line on stdio. Logs go to stderr. |
| Methods | `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, `prompts/list` |

| Option | Meaning |
| --- | --- |
| `--home <dir>` | Hub home; beats `AGENTHUB_HOME`. The installer writes it into the client's command. |
| `--profile <name>` | Profile under `<home>/mcp/profiles`; default `local` |
| `--self-test` | Reach the hub with the profile's credential and print a JSON report |
| `--version` | Print the version |

`AGENTHUB_URL` and `AGENTHUB_MCP_CREDENTIAL_FILE` override the profile.

Clients start the copy in `<AGENTHUB_HOME>/mcp`. After updating AgentHub, run `agenthub mcp install --client <client>` again, then connect again:
in an open Claude conversation, open `/mcp` when it is idle and choose Reconnect for agenthub; restart the Codex app.
`agenthub mcp status --client <client>` names a copy of another version. A conversation that runs one older than 0.14.0 cannot answer another conversation: its `replyChannel` is `unavailable`.
Its enrollment ticket and a handle it already has keep working.

**Other ways to do the same**

| Tool | Alternative |
| --- | --- |
| `agenthub_artifact_publish` | `agenthub artifact publish --file <json> --handle <handle>` reads a local file and sends its bytes. The hub never reads a path a client names. |
| `agenthub_instruction_read` | `agenthub instruction read --db <archive> --session <id> --ids <id,id>` reads the archive directly and read-only. |
