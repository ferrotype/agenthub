# Astra's PR #21 review fixes — 2026-10-30

This records the fixes to the [validated review](https://github.com/z3roshot/agenthub/pull/21#pullrequestreview-5709232647),
after the integration commit `e0caf50`. It supersedes the outstanding-findings
section of the [integration notes](agent-comm-astra-pr21-integration-2026-10-30.md).

## Changes

- A manual `SessionStart` or `UserPromptSubmit` with a runtime PID can take over
  a terminal managed attempt after its process and group have exited. The agent,
  session and open task remain the same. The new external attempt receives a
  fresh enrollment through its hook; previous credentials are revoked.
- Rejected manual hooks retain their process evidence across restart. Recovery
  cannot create another managed process while that evidence indicates a live or
  unidentified manual continuation. Activity observed during spawn also prevents
  the managed prompt from being released. Stale identified hooks remain fenced.
- Stopping enrollment permits ordinary use of the visible session, including
  workers, without reviving the stopped agent or its credentials.
- Normal exit cleans up the attempt's remaining process-group children without
  a launch-failure warning. Unconfirmed cleanup warns and blocks replacement.
  The API documentation explicitly states that background services in that group
  end with the attempt; hand-started external processes are never killed.
- Session lookup uses an index updated after database commit, rather than
  scanning historical agents on each ordinary hook.
- Grant fixtures canonicalize their temporary root. Naming fixtures allow five
  seconds for process startup; a new case deliberately delays startup beyond
  the previous 500 ms budget. Related naming protocol tests use the same budget.
- The two large completed-cleanup inventories now contain 48 lines of summaries
  instead of roughly 5,300 lines of raw fixture/process records. The dependency
  path is repository-relative. Historical raw inventories remain in Git history.

## Verification

Final full suite: **530 passed, 0 failed, 0 skipped**, across 56 files, including
Chromium. Node 24.22.1 on macOS arm64, default test concurrency, private HOME and
AGENTHUB_HOME, and a symlinked TMPDIR. `git diff --check` passed.

New regression coverage includes both runtime directions through managed resume,
acknowledgement, manual continuation, fresh credentials, a second delegation,
pending delivery during hub restart, and rejection of stale hooks without
releasing a manual held connection. It also covers manually continued workers,
stopped enrollment, unknown/manual process evidence across restart, surviving
process-group children, takeover rollback, spawn-time fencing, cleanup failures,
and indexed lookup after committed changes or rollback.

The first focused run exposed fixture errors: worker roles needed updating in
the fixture's relational columns, and a fake worker's restart exit notice needed
draining before asserting a held hook. The corrected focused lifecycle run passed
36 cases. The first broad run passed 529 of 530 cases and exposed another naming
fixture with a two-second startup budget; after correcting it, the final full
run passed all 530 cases. Production naming timeout behavior was unchanged.

These are real-process, fake-runtime and browser tests; no additional provider
inference was requested. Earlier real-model acceptance remains historical
evidence. No live hub database, global runtime settings or user session was
changed. The schema-11 upgrade and rollback requirements remain as documented
in the integration notes.

## Cleanup

The task root `/private/tmp/agenthub-pr21-review-fixes-nbo8eqad` contained all
disposable homes, fixtures, databases, process tracking and logs. Before removal,
all 1,135 recorded PID candidates and 143 detached-group candidates were absent,
and no process command referenced the task root. The root was removed. No managed
worktree was created. Only the source changes, regression tests and this concise
verification record remain; this note may be removed when its audit history is
no longer useful.
