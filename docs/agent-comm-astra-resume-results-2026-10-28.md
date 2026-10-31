# Agent communication: resume recovery experiment — Astra

**Research notes, 2026-10-28. Experimental evidence; not an accepted design or
implementation plan.** This follows the
[Claude proposal](agent-comm-claude-proposal.md) and the
[first experiment results](agent-comm-astra-experiment-results-2026-10-28.md).
The user's follow-up replaces hidden workers with labelled, visible workers and
requests automatic CLI resume after hub restart, with consumption recorded only
on acknowledgement.

## Current result

**All six live recovery cases passed across three batches.** The hub resumed
stopped coordinators in both runtimes without human input during recovery. The
original session IDs and remembered context survived. Uncommitted deliveries
were redelivered; committed acknowledgements suppressed replay even when the
reply was lost. Workers remained labelled and visible in the tested listings.
Five local state/argument tests also pass.

This demonstrates CLI resume as a recovery path for a stopped, hub-managed
coordinator with a pending result. It does not select a production transport or
establish native-subagent equivalence. Installed versions were Codex CLI
**0.163.0** and Claude Code **2.1.311**; the requested models were `gpt-6-astra`,
`fable` for Claude coordinators, and `opus` for Claude workers.

## Implemented experiment

The fixture remains separate from production AgentHub. It reuses the existing
launcher and hook client, but introduces recovery only in the disposable server's
`recoveryMode: "resume"` path.

1. A coordinator starts in Codex Astra or Claude Fable and delegates through an
   MCP tool to the opposite runtime: Claude Opus or Codex Astra. It repeats the
   spawn request to check deduplication, sends a marker, and exits completely.
   Its Stop hook is not held.
2. The worker publishes a result with a fresh random proof appended by the hub.
   The hub persists a delivery ID and result while leaving `consumedAt` unset.
3. The test driver restarts the hub. The hub itself discovers the pending result,
   checks that the coordinator has no live process, and resumes the recorded
   session with that result as peer data in the prompt.
4. The coordinator calls `acknowledge(deliveryId, text, contextProof)`. The hub
   requires its current execution credential, the receiving coordinator's own
   delivery, exact result text, and a marker remembered from the original
   conversation. That marker is deliberately omitted from the resume prompt and
   MCP results. It tests restored context; it is not a proposed production auth
   mechanism.
5. A valid acknowledgement atomically records the receipt and `consumedAt` in the
   fixture's JSON state. Repeated acknowledgements return the existing outcome.
   A further reboot must not resume an already consumed delivery.

The source uses the documented explicit-session CLI operations:
[`codex exec resume`](https://learn.chatgpt.com/docs/non-interactive-mode#resume-a-non-interactive-session)
and [`claude --resume`](https://code.claude.com/docs/en/cli-reference).
Existing sandbox and permission flags remain in place. The intended session
identity, actual hook identity, execution ID, process ID, and delivery attempts
are recorded independently.

## Live matrix

| Fault point | Codex coordinator → Claude worker | Claude coordinator → Codex worker |
|---|---|---|
| Result pending at boot; coordinator already exited | Pass | Pass |
| Hub dies before acknowledgement commit; coordinator then dies | Pass | Pass |
| Hub dies after acknowledgement commit but before reply; coordinator then dies | Pass | Pass |

Every passing case recorded one exact receipt, the original session and context,
one worker, and no replay after acknowledgement. Before-commit failures produced
two resume attempts with the same delivery ID; normal recovery and after-commit
failures produced one. Immediately after the injected faults, before-commit
cases had zero receipts and no consumption timestamp; after-commit cases had one
receipt and a consumption timestamp. The driver injects crashes; the hub issues
the resume commands itself without a human prompt after boot.

The `latestMatrix` in [the results](../experiments/agent-comm/resume-results.json)
identifies the latest trial for each scenario and its location in retained run
history. It selects the latest trial even when that trial fails, rather than
hiding failures by selecting only successful runs.

The test has an explicit boot barrier so a result remains queued until the
driver restarts the hub. This is experimental scheduling, not a recommendation
to wait for restarts in production. After that barrier, a bounded reconciliation
loop can retry pending results when a coordinator exits without acknowledging.

## Execution notes

The first run could not authenticate Claude because its OAuth session had
expired. It was stopped and cleaned up; subsequent fetch errors in that aborted
run are not independent recovery failures. After the user reauthenticated, the
normal cases passed. The probe now borrows only the current access token in child
environments, so isolated test sessions cannot rotate the user's refresh token.

Two crash trials were incomplete because Codex returned HTTP 429 with retry
delays of approximately 460 and 445 seconds. Neither reached its intended
acknowledgement fault point. After each delay, only unfinished scenarios were
rerun; all eventually passed. The driver gained case selection and longer normal
condition deadlines, up to fifteen minutes, while the acknowledgement assertions
remained unchanged. Shorter startup, shutdown, and checkpoint bounds are separate.
Earlier attempts remain in the evidence instead of being discarded.

## Delivery, consumption, and visibility

The fixture distinguishes:

- **Accepted:** persisted in the recipient inbox.
- **Injection attempted:** included in a particular resume invocation. This is
  neither confirmed reading nor task completion.
- **Consumed:** an authenticated, matching acknowledgement has been committed.

This permits at-least-once redelivery before acknowledgement and an idempotent
consumption record. It does not make the model's other actions exactly once. If
the acknowledgement commits but its reply is lost, the delivery is consumed even
though the coordinator may not have seen success or saved its final answer.

Workers have `hubManaged`, `role`, `delegatedBy`, a runtime session ID, and a name
of the form `agenthub:worker:<id>`. The measured visibility checks were
`claude agents --json` with `--name`, and Codex `thread/name/set` followed by
`thread/list` including `exec` sources. Native label/list checks passed in all
six scenarios. The application must not filter out these workers;
this does not require changing the native tools' defaults.
Desktop listings and native subagent trees are outside this probe.

## Limits and retained evidence

This is a single-server experiment. PID checks are conservative and do not
validate process identity after PID reuse. There are no distributed leases,
cross-host recovery, launch-window reconciliation, retry backoff, or mixed-tree
cancellation. Atomic JSON replacement tests process-crash behavior, not durable
storage across power loss. Runtime session files and valid authentication must
survive for CLI resume to work. Scoped credentials assume cooperative workers
under one OS account, not hostile filesystem isolation.

Retained sources and evidence:

- [Recovery probe](../experiments/agent-comm/resume-probe.mjs),
  [state and argv helpers](../experiments/agent-comm/resume-state.mjs), and
  [five local tests](../experiments/agent-comm/resume-state.test.mjs).
- [Disposable server](../experiments/agent-comm/fabric-server.mjs) and
  [MCP bridge](../experiments/agent-comm/fabric-mcp.mjs).
- [Run results](../experiments/agent-comm/resume-results.json) and
  [cleanup inventory](../experiments/agent-comm/resume-inventory.json).
- [Reproduction instructions](../experiments/agent-comm/README.md#resume-recovery-follow-up).

No production hub, user flow, database, or worktree was used. Private runtime
homes, MCP credentials, transcripts, and logs were removed after owned process
groups were verified absent. Exact task-scoped Claude keychain locations and
owned socket paths were also checked. Sanitized research evidence is retained
for reproducibility; it can be removed with this report and the experiment
directory when the research is retired. Earlier research documents are separate.

The requested experiment is complete. A stopped coordinator can be continued
through either CLI while the hub owns durable delivery and acknowledgement
state. Broader lifecycle control and production reliability remain unproven;
no production architecture plan or integration was added by this experiment.
