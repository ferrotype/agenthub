# Astra's PR #21 integration notes — 2026-10-30

This records the conflict resolution after PR #22 merged as `c1db4e0`,
starting from PR #21 at `11002e1`. It is test evidence for this integration,
not approval to merge the delegation feature.

The subsequent [review fixes](agent-comm-astra-pr21-review-fixes-2026-10-30.md)
address the outstanding findings below and record the final passing suite.

## Resolution and compatibility

- Preserve main's usage migration 9 byte for byte. Move delegation to migration
  10 and cancellation timestamps to migration 11, including the foreign-key
  checks for rebuilt enrollment and handle tables.
- Resolve the persistence and review-draft tests using `SCHEMA_VERSION`; update
  delegation migration fixtures to the new numbering.
- Test upgrades from schemas 6, 8 and 9 using disposable databases. The new
  schema-9 fixture preserves usage events and cursors, sessions, messages,
  runs, review drafts, enrollments, handles and probes. It also checks reopen
  and rollback of a failing credential rebuild before a successful retry.
- A read-only metadata check found schema 6 at the default local hub home.
  Its database was not migrated or used for test writes.
- Existing flows and MCP role operations remain available. Delegation is an
  explicit, separate API; it does not automatically compose with the parallel
  comparison flows from #22.
- The database upgrade is forward-only. Older hub versions reject schema 11;
  rollback requires a matching pre-upgrade backup. Pre-merge experimental #21
  databases numbered 9/10 used a different sequence and are not supported
  upgrade sources. All earlier recorded delegation experiments were disposable.

## Validation

On macOS arm64, Node 24.22.1, with isolated HOME, AGENTHUB_HOME and a symlinked
TMPDIR, using the installed Chromium and no model calls:

| Check | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Full suite, default test concurrency, 56 files | 512 | 1 | 0 |
| Final migration test file, after adding schema-6 coverage | 4 | 0 | 0 |

The second run repeats three cases and adds one: 514 distinct cases overall,
513 passing and one failing. Browser, comparison, MCP, recovery and migration
checks passed. `git diff --check` passed.

The failure is the previously validated path assertion in
`headless-grants-adversarial.test.mjs`: expected `/tmp/...`, actual canonical
`/private/tmp/...`. The reviewed label-helper timeout flake did not reproduce
in the final full run; its test is unchanged.

An initial sandboxed browser launch was denied by macOS. An earlier broad run
was discarded because a temporary process-tracker wrapper changed Node's
promisified `execFile` return shape. The final full run used a corrected tracker
that leaves `execFile` untouched and allowed Chromium to start.

## Remaining review findings

The [review on PR #21](https://github.com/z3roshot/agenthub/pull/21#pullrequestreview-5709232647)
still blocks merging. After a managed resume exits, hand-continuing that session
can have its hooks rejected and allow a second process to be resumed on it.
The agent lifecycle implementation is unchanged by this conflict resolution.
The normal-exit process-group cleanup warning and the two reviewed test defects
also remain to be addressed.

## Cleanup

All temporary state and tracker logs were confined to the task root
`/private/tmp/agenthub-pr21-merge-es4xy4zu`, which was removed. Before removal,
all 1,014 recorded PID candidates and 103 detached-group candidates were absent;
no process command referenced the task root. No managed worktree was created.
Only this concise evidence note and the regression tests are retained; removing
this note removes the integration summary, not any live hub records.
