# Astra's PR #21 follow-up review checks — 2026-10-31

This is an implementation and experiment record, not an architectural contract.
It follows the [review of `607d636`](https://github.com/z3roshot/agenthub/pull/21#pullrequestreview-5721129040).
That review confirmed the original blockers were fixed and identified two minor
issues plus a real-CLI validation gap.

## Changes

When recovery replaces an external attempt, its record now becomes `superseded`,
with an exit timestamp and the replacement attempt ID. This happens in the same
transaction as the new reservation and credential rotation. Failed reservation
rolls all of it back. Existing terminal attempts retain their exit evidence.
This corrects future attempt history; it does not backfill old historical rows.

Worker enrollment now says “This session is AgentHub worker …”, which also fits
a session continued by hand. No schema or API contract changes were needed.

## Automated checks

- Focused recovery, identity and delegation tests: **31 passed**.
- Full suite: **532 passed, 0 failed, 0 skipped**, across 56 files, including
  Chromium, at default concurrency. macOS arm64, Node 24.22.1, isolated HOME and
  AGENTHUB_HOME, symlinked TMPDIR. Duration: 74.7 seconds.
- New regressions cover repeated external-to-managed replacement, preservation
  of terminal records, and rollback of attempt closure and credential revocation.
- `git diff --check` passed.

## Real CLI continuation

The review's coverage claim was correct before this follow-up: earlier live
experiments covered automatic recovery, while manual takeover used fake runtimes.
The reusable production-hub probe now accepts `--manual-continuation` to exercise
the real command-line continuation path after automatic recovery has finished.

Both directions passed **14 assertions each** using Codex CLI 0.163.0 and Claude
Code 2.1.311: Astra → Opus and Fable → Astra. Each trial included peer messages,
duplicate-spawn deduplication, a forced hub crash, same-session automatic resume,
model acknowledgement, and then an unmanaged continuation of the recovered
coordinator through private user-level hooks. The continuation received neither
a hub launch ID nor inline hook flags; the fixture did not supply enrollment
credentials or impersonate an agent.

| Continuation | PID delivered by the hook | Observed real process |
| --- | --- | --- |
| `codex exec resume` | `process.ppid` in the hook client | Codex PID/process group `91827` |
| `claude -p --resume` | Claude's `CLAUDE_PID` | Claude PID/process group `98201` |

In each case the hub created a new external attempt for the same agent/session,
the model connected with fresh credentials, all previous handles were revoked,
and the model proved it remembered the original context. Three reconciliation
cycles left that manual attempt in place. The attempt history at the checkpoint
was `external:superseded → resume:exited → external:registered`.

These are real headless CLI invocations, not interactive TUI attachment tests.
There were no pending deliveries during the three-cycle manual checkpoint;
pending-delivery races and manually continued workers remain covered by the
existing fake-runtime regressions. One live trial per direction does not establish
reliability across all runtime versions or local shell configurations.

The [sanitized results](../experiments/agent-comm/manual-continuation-live-2026-10-31-results.json)
contain runtime versions, production source hashes, assertions and PID evidence.
All recorded source hashes matched the final production files. The
[inventory](../experiments/agent-comm/manual-continuation-live-2026-10-31-inventory.json)
records the owned sessions, agents, tasks, process groups and cleanup.

## Cleanup and retention

The test root `/private/tmp/agenthub-pr21-manual-review-_5v1vntv` was removed after
all 539 recorded PID candidates and 59 detached-group candidates were absent,
with no remaining process command referencing it.

The live-probe root `/private/tmp/agenthub-milestone-one-manual-YYGhI4Dc` was removed
after all 14 owned process groups were verified absent. The task-scoped Claude
keychain item was absent, and no owned native sockets remained. No live hub data,
global runtime configuration, ordinary user session or managed worktree changed.
Only source, tests and sanitized evidence remain. Remove this note and the two
linked evidence JSON files when this audit history is no longer needed; the
reusable probe is shared with earlier experiment records.
