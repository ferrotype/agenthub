# Extended AgentHub testing notes

Date: 2026-10-29. This follows the
[unattended setup and recovery slices](agent-comm-astra-follow-up-slices-2026-10-29.md).
The user requested additional testing after those slices were complete. These
are implementation evidence and limitations, not an architecture decision.

## Faults found and corrected

| Reproduction | Correction |
| --- | --- |
| A symlinked `--cwd` skipped the real repository's restrictive configuration and reported configured grants. | Resolve the actual directory before discovering project configuration ancestors; regressions cover both runtimes. |
| A naming helper emitted JSON `null`, causing an uncaught property-access error in the hub. | Ignore null, scalar and array frames before interpreting RPC replies. |
| A failed owner-stop database transaction left the cached agent ended, so retry skipped cancellation and delivery cleanup. | Publish the changed cached record only after commit. |
| A failed resume reservation changed the cached attempt and spent retry budget without a persisted attempt. | Stage attempt/spec/recovery changes; publish only after the reservation and credentials commit. |
| A failed acknowledgement transaction left an acknowledgement in cached history without consuming the delivery. | Commit delivery consumption and staged history together before publishing the cache change. |
| A failed worker-failure transaction left cached failure state while task and credentials remained active. | Stage failure state and history, retaining the original cache on rollback. |

The database regressions use real SQLite abort triggers and the real credential
store, for both runtimes. They check rollback and successful retry. Independent
review confirmed that commit callbacks preserve the shared agent object's
identity and that post-commit side effects retain their existing order.

## Additional coverage

- 450 Codex exposure/grant combinations, 64 Claude permission-layer placements,
  generated wildcard comparisons, symlinks, nested repository boundaries,
  malformed/oversized/deep configuration, and read-only behavior.
- 32 seeded delivery traces with 80 operations each: duplicate sends, transport
  failures, concurrent dispatch, exact and malformed acknowledgements, and
  database reloads. A small independent model tracks expected acceptance and
  consumption across the 2,560 operations.
- Overlapping completion calls, acknowledgement before transport completion,
  and restart after settlement.
- Fragmented/noisy naming replies, Unicode, bounded error output, broken stdin,
  prompt withholding until a durable launch receipt, multi-megabyte backpressure,
  and 24 concurrently exiting fake processes.
- The full repository suite, including its cached Chromium browser tests.
- Fresh production-hub live acceptance in both runtime directions, recorded
  separately from earlier results. The reusable probe accepts an optional
  evidence filename prefix and waits for the bounded naming retry policy.

## Live acceptance

Both directions passed on Codex CLI 0.163.0, Claude Code 2.1.311 and Node
24.20.0: Astra → Opus, and Fable → Astra. Each case passed 12 assertions using
the production hub and MCP bridge. The models themselves called the tools and
acknowledged the exact rendered messages; the fixture controlled timing and
checked a context secret that was never sent to the worker.

Both cases verified one worker despite repeated spawn calls, bidirectional
messages, a forced hub crash, exactly one automatic coordinator resume in its
original session, preserved context, final-result acknowledgement and an empty
pending inbox. Native listings showed the worker labels. A further restart
produced no replay during the 2.5-second observation window, spanning at least
two one-second reconcile intervals. Resume started 12.1 seconds after restart
in the Codex-coordinator case and 9.1 seconds in the Claude-coordinator case.

The [fresh live results](../experiments/agent-comm/extended-testing-live-results.json)
and [live inventory](../experiments/agent-comm/extended-testing-live-inventory.json)
are separate from the earlier acceptance files and include source hashes.
All 12 recorded live process groups were verified absent; the private runtime
root and task-scoped credential artifacts were removed. The ordinary live hub
and global runtime settings were not changed.

This is one fresh trial per direction with explicit private tool grants. It
does not prove unrestricted configurations, long-duration reliability or all
provider/model versions. The Codex label succeeded on its first live attempt;
retry/failure behavior was exercised by deterministic and real fake-process
tests, not an injected provider outage. Generated permission cases still test
the advisory parser, not effective runtime authorization.

## Automated results and cleanup

**491 distinct automated test cases passed, with no failures or skips.** The
initial complete sweep ran 60 browser tests and 429 remaining tests. Two more
completion-race cases were added while it ran. A final 104-case batch checked
all 44 recovery stress cases and reran the 60 browser tests against the frozen
source. The 102 overlapping executions are excluded from the distinct count.
The remaining-test sweep and final batch ran with unchanged production source;
the earlier browser batch overlapped the fixes and was therefore repeated.

Separate focused runs passed 25 grant/CLI checks, 92 recovery checks and 17
lifecycle checks. These overlap the complete sweep and are not added to its
count. Generated policy cases and the 2,560 state-machine operations are also
reported separately. The three new regression files are included in
`npm run test:backend`. `git diff --check` passed.

The [automated verification record](../experiments/agent-comm/extended-testing-review-checks.json)
contains commands, durations, reproduced failures, counts and source hashes.
The [development inventory](../experiments/agent-comm/extended-testing-inventory.json)
now retains a concise cleanup summary; the raw fixture identifiers were removed
after cleanup and remain available in earlier commits. All 97 recorded process/group
candidates were absent before the exact task root was removed, including 138
remaining fixture databases, browser profiles, private homes and raw logs.
Focused suites had already removed their own fixtures. The live probe separately
removed its private root and verified its 12 owned groups; those PIDs are
included in the final 97-candidate check.

Only implementation/tests, these notes and sanitized evidence remain. Changes
are local and uncommitted. No concurrency, transport or UX feature work was
added during this testing pass.
