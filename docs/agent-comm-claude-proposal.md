# Proposal: what to decide before planning cross-runtime agent communication

**Status: proposal by Claude (Fable 5.1), written 2026-10-28 and revised the same day after Astra's two
experiment reports; not an accepted decision.** It reconciles two research notes,
[research-subagents-cross-runtime.md](research-subagents-cross-runtime.md) (Claude) and
[research-notes-astra-cross-runtime-subagents.md](research-notes-astra-cross-runtime-subagents.md)
(Astra), with the measured results in
[agent-comm-astra-experiment-results-2026-10-28.md](agent-comm-astra-experiment-results-2026-10-28.md)
and [agent-comm-astra-resume-results-2026-10-28.md](agent-comm-astra-resume-results-2026-10-28.md).
Two items in section 3 are decisions Cristian took on 2026-10-28 between the two experiments and are
marked as such; everything else is recommendation. The ACP adapter facts come from the two projects'
GitHub READMEs as read on 2026-10-28 and from Astra's probes of the pinned versions.

## 1. Where the two notes already agree

Both end at the same server: a headless hub that owns cross-runtime delegation, identity, messaging,
task state and recovery, reuses each runtime's native agent loop, and only observes native children.
Both distinguish "natural delegation" (a coordinator in one runtime delegates to a worker in the other,
exchanges messages and gets a result), which is achievable through a shared tool interface, from "exact
native equivalence" (a foreign worker with the same identity, context inheritance, controls and native
UI as a native child), which the stock interfaces do not provide. Both say peer messages can never carry
user authority, and that acceptance of a message proves nothing about it being read, just as the end of
a turn proves nothing about a task being complete.

## 2. What the experiments settled

Installed versions: Codex CLI 0.163.0, Claude Code 2.1.311, Claude Agent SDK 0.3.312, `codex-acp` 2.3.0,
`claude-agent-acp` 0.98.0. Probes, results and inventories are under
[experiments/agent-comm](../experiments/agent-comm/README.md). All of it ran against a disposable
service that reuses the production launcher and hook client; the production hub was not touched.

| Question | Result |
|---|---|
| Natural delegation through direct hub tools, both directions | Works. A Codex coordinator delegated to an Opus worker and a Fable coordinator to a Codex worker: spawn, one message each way mid-task, and a result carrying a fresh proof marker that the coordinator recorded verbatim. No proxy agents were needed |
| Idempotent spawn | A repeated request returns the existing worker, including after a hub restart. The window between creating the process and recording its PID was not exercised |
| Result delivery through a held Stop hook | Works while the hub stays up. When the hub restarts mid-hold, the coordinator's turn ends and its process exits; the result persists but nobody receives it. The hook client retries only a refused connection ([hook-client.mjs:89](../hooks/hook-client.mjs:89)), and the production hub's policy today is to alert the human to resume the session ([hub.mjs:675](../server/hub.mjs:675)) |
| Recovery by CLI resume owned by the hub | Works: six of six cases, both directions, at three fault points (result queued while the coordinator is already stopped; hub crash before the acknowledgement commits; hub crash after the commit but before the reply). The original session id and its remembered context survived. Uncommitted deliveries were redelivered exactly once more, committed ones never replayed |
| Transport capability spike | All four transports pass all five rows: stream events, interrupt a turn, inject into a running turn, wake an idle session, scope MCP per worker. Codex steering exists after all, as the ACP v1 `_session/steering` extension. The Codex App Server injects a peer result as tool output (`turn/start.toolOutput`); the Claude SDK injects a user message with a peer origin and `priority: "now"`. None of these connections survive a hub restart by themselves |
| Hiding workers with `CLAUDE_CODE_CHILD_SESSION=1` | Does not work on 2.1.311: the worker appears in `claude agents --json`, with `--all`, and in SDK session history. A Codex `exec` thread is absent from the default thread list only because the default filter excludes exec sources; asking for them finds it |

Three integration facts to carry forward. The SDK reported `result.subtype: "success"` for an
expired-token failure, so success has to be read from the content, not the subtype. `settingSources: []`
did not exclude account-connected MCP servers; `strictMcpConfig: true` did. Codex answered two trials
with HTTP 429 and retry delays of about seven minutes, which any recovery deadline has to tolerate.

What the ACP adapters offer, from their READMEs and the probes:

- `claude-agent-acp` (Apache-2.0, agentclientprotocol org) wraps the Claude Agent SDK. ACP v2 baseline:
  `session/new`, `session/list`, `session/resume` with replay, `session/close`, `session/prompt`,
  `session/cancel`. Child sessions are visible with a work state, and `session/cancel` on a child stops
  it. Stated limits: "A client cannot prompt or otherwise change a child"; "Steering and the AIR
  extensions are v1 only for now". The probe used v1 and steering worked.
- `codex-acp` (Apache-2.0, same org) "starts the Codex App Server, translates ACP requests into Codex
  operations, and maps Codex events back into the client." Native subagent sessions are enabled only
  after capability negotiation and rest on a draft RFD. Its permission requests identify a tool call by
  an opaque id, so a client has to correlate earlier events before it can approve even a known fixture.
- Both publish preview builds from every push to `main` and name no individual maintainers.

## 3. Decisions

1. **Milestone one is symmetric natural delegation with direct hub tools, both directions, and nothing
   more.** Confirmed live. No proxies, no board, no native-child control.
2. **The hub's identity model generalizes from flow roles to agents, in Astra's shape.** Agent, runtime
   session, task and attempt are distinct, and the credential is bound to the attempt: the fixture
   rejects a tool call from a superseded execution and a hook whose launch id does not match its
   execution. `RoleIdentity` in [`server/mcp.mjs`](../server/mcp.mjs) depends on a running flow and a
   role binding; it is the first thing that changes.
3. **Native children are observe-only.** Unchanged and still untested: `SubagentStart` and
   `SubagentStop` hooks on the Claude side (they carry `agent_id` and `agent_type`), the catalog read on
   the Codex side, and no team or state files touched.
4. **Decided 2026-10-28, tested: hub-launched sessions stay on the CLI launch path, and recovery is CLI
   resume owned by the hub.** On boot and on a short reconcile interval, a coordinator with undelivered
   results, no live process and no held connection is resumed in its original session
   (`claude -p --resume <id>`, `codex exec resume <id>`) with the pending deliveries as the prompt. A
   delivery has three states, accepted, injected and consumed, and only an authenticated acknowledgement
   naming the delivery id and the exact text consumes it. Redelivery is at-least-once before that and
   idempotent after. The held Stop hook stays as a latency shortcut, not as the guarantee. The
   child-session flag is dropped.
5. **Decided 2026-10-28, tested: workers are labelled, not hidden.** The hub names them
   `agenthub:worker:<id>` (`claude --name`, Codex `thread/name/set`) and records owner, role,
   `delegatedBy` and runtime session id; nothing filters the native listings. Desktop presentation and
   native subagent trees are untested.
6. **Persistent transports are for live control, not for milestone one.** The App Server, the SDK or the
   ACP adapters add interrupt, mid-turn injection and a peer provenance for results that the CLI path
   cannot give. Choose between them only after a reconnect test: whether a client can reattach to a
   running session after the hub process restarts, or whether the runtime has to be owned by a
   supervisor that outlives the hub.

## 4. What the fixture leaves open

In the order they matter for a plan:

- **Launch window.** A crash between creating a process and recording its PID leaves an unowned worker.
  Spawn needs a reservation written before the process starts and a reconcile step that adopts or stops
  what it finds.
- **Liveness.** The fixture uses PID checks and three resume attempts, with no PID-reuse check, lease or
  backoff, on one hub process on one host.
- **Message dedup.** A retried `send` can enqueue twice; only spawn and acknowledge are idempotent.
- **Codex session ids.** The hub learns them from the first hook, so a Codex coordinator that dies before
  any hook fires has nothing to resume. The `thread.started` event on the exec JSON stream is the other
  source.
- **Authority.** Peer data arrives as prompt text behind a textual disclaimer; on the Codex App Server it
  can arrive as tool output. Sender verification stays the hub's job on every transport.
- **Isolation.** Credentials are per attempt, but a worker with filesystem access under the same OS
  account can read another worker's private configuration.
- **Auth lifetime.** Resume needs valid credentials and intact runtime history; an expired OAuth token
  stopped a whole batch.
- **Native children.** Enrollment, a scoped credential through `SubagentStart`'s `additionalContext`, and
  cancellation across mixed native and hub-managed descendants remain untested. Interrupting a turn,
  cancelling an assignment and closing a session are three different operations.

## 5. Parked

Thin proxy wrappers (section 4.3 of the Claude note), the Codex remote message board, a custom Codex
build around `AgentControl`, any attempt to write Claude team files or Codex's state database, and
`CLAUDE_CODE_CHILD_SESSION=1`.
