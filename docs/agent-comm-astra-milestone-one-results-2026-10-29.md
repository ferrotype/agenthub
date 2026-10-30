# Milestone one: implementation review and acceptance notes

Date: 2026-10-29. Review by Astra of Claude's implementation at `c0c5b20`
on `feat/agent-comm-m1`, followed by local corrections. This is a record of
measured behavior and remaining limits, not a production-readiness declaration
or a replacement architecture proposal.

The earlier [resume experiment](agent-comm-astra-resume-results-2026-10-28.md)
tested a disposable prototype. The acceptance probe in this review uses the
actual `server/hub.mjs`, production MCP bridge, installed CLIs, and their real
models. The distinction matters: the prototype's six fault cases do not establish
that the production implementation passes the same matrix.

## Review corrections

| Issue in the first implementation | Correction and regression evidence |
| --- | --- |
| Task completion committed before result delivery, so a crash could leave a completed task with no deliverable result. | Completion and result insertion share one transaction; transport runs after commit. Rollback leaves no false in-memory history or recovery reset. `test/agent-delivery.test.mjs`. |
| Resume promoted old credentials to the replacement attempt, allowing a stale process to act as the current attempt. | Resume preserves the runtime session but revokes old handles and issues a fresh one-use enrollment. Used-token retries cannot resurrect revoked credentials; operations revalidate after request-body parsing. `test/agent-identity-recovery.test.mjs`. |
| Stale hooks, including `SessionEnd`, could mutate a replacement session or release its hold. | Check launch, attempt, runtime and session identity before session/outbox changes. Late exit callbacks cannot settle the new attempt. `test/agent-hook-recovery.test.mjs`. |
| Owner cancellation was recorded as consumption. | Migration 10 adds `droppedAt` and backfills recorded version-9 drops without changing genuine acknowledgements. Only acknowledgement sets `consumedAt`. Migration upgrade and delivery tests. |
| A stale persisted outbox could replay an acknowledged result after restart; concurrent dispatch could submit it twice. | Recheck durable pending state before draining every outbox path, prune settled copies, and share concurrent dispatch. A failed asynchronous native send cannot enqueue a newly settled delivery. Delivery tests. |
| Launch ownership was persisted only after the child could start work; unknown reservations could launch a duplicate. | Persist the PID receipt before releasing task input. Unknown launch outcomes retain an explicit block; replacement requires confirmed termination. Lifecycle and launcher tests. |
| Multiple pending results could exceed OS argument-size limits. | Initial and recovery prompts travel on stdin. Large Unicode payload tests check exact content for both launch syntaxes. `test/launch-stdin.test.mjs`. |
| Process-group escalation stopped checking after the leader exited, leaving children that ignored SIGTERM. | Escalate the exact group or process target that accepted SIGTERM. `test/launch-process-group.test.mjs` uses a real child that ignores SIGTERM. |
| Owner stop erased an unknown launch outcome; leader exit could allow recovery while old group children survived. | Preserve unresolved attempts and alerts until the outcome is known. Reconcile confirms group termination before settlement or resume, preserving the original exit status and clearing resolved ownership blocks. Lifecycle tests cover stopped reservations, exit callbacks and restart discovery. |
| A reserved resume was marked injected before the runtime could even start. | Record resume injection after a successful launch receipt for the current attempt. Missing binaries and receipt failures leave it pending; already acknowledged/dropped rows and superseded attempts are not changed. Delivery regressions cover these races. |

The plan's [review corrections](agent-comm-implementation-plan-milestone-one.md#implementation-review-corrections--2026-10-29)
and [API reference](api.md) describe the resulting contract. The original
proposal remains visible as history.

## Verification

Final automated verification passed **169 tests** across three non-overlapping
groups: 141 backend tests, 22 existing shared delivery/flow-launch/execution/hook
tests, and six CLI/review-draft compatibility tests. The backend group includes
the new delivery, credential, migration, lifecycle, stdin and process-group
regressions. Syntax and whitespace checks passed.

The initial baseline had one sandbox-related failure: its restart test could
not inspect a process with `ps`. The same case passed with process inspection
available. No production liveness guard was weakened to make that test pass.

## Production acceptance method

The opt-in [probe](../experiments/agent-comm/milestone-one-probe.mjs) runs one
coordinator/worker pair per direction in a private runtime home and
`AGENTHUB_HOME`. The models call production connect, spawn, send, receive,
complete and acknowledge tools. The separate
[fixture MCP server](../experiments/agent-comm/milestone-one-fixture-mcp.mjs)
only controls enrollment/result timing and checks remembered context; it never
acknowledges a delivery or impersonates an agent.

The driver waits for peer messaging and a held coordinator Stop hook, kills
the disposable hub, waits for that coordinator process to exit, restarts the
hub and releases the worker. The hub must resume the original coordinator
session itself. The model must connect its fresh credential, acknowledge the
result and reproduce a marker from its original context that was absent from
the worker task and recovery prompt.

A first setup trial stopped before enrollment: the isolated Codex configuration
required approval for the fixture tool while running headlessly. The probe
now explicitly approves only its two configured local MCP servers and uses the
installed configuration schema's `tool_timeout_sec`. That failed trial remains
in the compact evidence; it is not a production acceptance pass.

This exposed a real deployment prerequisite: the default MCP installer writes
connection settings only. Codex CLI 0.163.0 headless execution defaults to
`never`; its default MCP approval behavior rejects these unapproved calls.
Claude's unattended behavior also depends on permission settings. The
[API setup instructions](api.md) now show explicit per-tool grants for the
owner to choose. The probe's private grants are part of its tested setup;
out-of-the-box installation without suitable permissions is not established.

## Observed live results

Both directions passed on 2026-10-29 using Codex CLI **0.163.0**, Claude Code
**2.1.311** and Node **24.20.0**. Requested models were `gpt-6-astra` for Codex,
`opus` for the Claude worker and `fable` for the Claude coordinator. This is
not a model-quality or performance comparison.

| Coordinator → worker | Automatic resumes | First resume after restart | Session/context and result ACK | Native worker listing |
| --- | ---: | ---: | --- | --- |
| Codex → Claude (`codex-44a9aca9`) | 1 | 10.102 s | Passed | `claude agents --json`, expected label found |
| Claude → Codex (`claude-fdcfa98c`) | 1 | 11.132 s | Passed | App Server `thread/list`, `sourceKinds: ["exec"]`, expected label found |

Each coordinator actually made two completed spawn calls with the same
`requestId`. Both returned the same worker; the second receipt had
`replayed: true`. The compact results retain only sanitized call metadata.
Each worker acknowledged its coordinator's message, each coordinator
acknowledged its worker's result after automatic resume, and both coordinator inboxes were
empty at the end. No additional resume or pending result appeared during the
2.5-second observation after a second hub restart.

The timing includes waiting for the released worker to complete; it is not
isolated runtime startup latency. These two live cases exercise restart before
result completion. They do not expand into the prototype's six-case live
fault-injection matrix.

One final correction followed the live run: moving the resume injection marker
from reservation to successful launch receipt. The focused delivery suite then
passed 18 tests. The live evidence above predates that narrow change; its final
behavior is covered by deterministic regression tests, not a repeated live run.
The receipt establishes prompt submission to the started process, not stdin
drain or model consumption. Only the explicit model acknowledgement establishes
consumption.

## Limits and follow-up

- This is a single-host CLI adapter with one open task per coordinator and no
  worker spawning. It does not control either runtime's native subagents, add
  cross-worker communication, or provide persistent transport adapters.
- Delivery is at least once until acknowledgement. A native push submitted
  before an acknowledgement cannot be recalled. Agent tool idempotency does
  not make arbitrary model side effects exactly once.
- Resume depends on valid credentials, the original runtime history and an
  accessible working directory. Unknown launch ownership blocks instead of
  guessing that a process is absent.
- Restored PID ownership still uses the runtime command check. Stronger
  process birth/ownership evidence remains separate hardening work.
- Workers share the OS account; scoped hub handles are not an OS isolation
  boundary. Listing visibility is tested explicitly rather than inferred from
  a hidden-session flag.
- The duplicate-spawn check covers the same request ID, not deduplication of
  semantically similar tasks with different IDs. Replay suppression after the
  final restart is observed for a bounded 2.5 seconds.
- No production-path live fault injection immediately before/after the
  acknowledgement commit has been claimed here. The prototype's corresponding
  cases and the production regression tests are separate evidence.

## Evidence and cleanup

Live runs retain only compact
[results](../experiments/agent-comm/milestone-one-results.json) and an
[inventory](../experiments/agent-comm/milestone-one-inventory.json). Raw logs,
runtime homes, credential copies, fixture databases and workspaces belong to
dedicated temporary roots. Cleanup verifies owned process groups before
removing those roots; incomplete cleanup must be reported as retained state.
The user's running hub, ordinary sessions and global runtime settings are not
used by this exercise.

The successful live run verified all 12 owned process groups absent and removed
`/private/tmp/agenthub-milestone-one-20261029-lbM07L`, including private runtime
histories and credentials. The failed setup trial's groups and root were also
removed. No live-hub records were soft-deleted or hidden as a cleanup shortcut.

The automated test root
`/private/tmp/agenthub-m1-review-20261029-DY1c7O` was also removed after
inventorying 194 disposable fixture databases and verifying absence of all
154 recorded PID/group candidates. The one fake process left by the original
sandbox-blocked baseline was identified by its exact fixture command and
terminated before cleanup. The
[verification record](../experiments/agent-comm/milestone-one-review-checks.json)
retains test counts, source hashes and cleanup evidence, without raw logs or
credentials. Each reviewer's additional focused-test roots were separately
removed after their owned processes exited.

These compact files and the probe remain as reproducible review history. They
can be removed together without deleting user sessions or live-hub data.
