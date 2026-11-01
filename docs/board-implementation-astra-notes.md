# Boards implementation: Astra review and validation notes

2026-10-31. Working notes for PR #30, not a new authoritative design. The design and
plan remain proposals; [the API reference](api.md#boards) describes the implemented
contract.

PR #29 was reviewed and merged before this work. Its follow-up clarifies client
credential scope, current-state replay responses, and optional HTTP error status.
The updated `main` was merged into #30 without rewriting either branch's history.

## Review fixes

- Replay authorizes the stored post's scope. A session reused in a later run cannot
  obtain its earlier private post by reusing an old request id.
- Concurrent retries of the same correction recheck replay after Git and before
  checking the predecessor, so both receive the same accepted post.
- Default shared listings use normalized remote identity, including posts from
  another clone of that remote.
- Drift comparisons normalize dot segments, including persisted slice-one paths.
  A repository-root path covers all changed files.
- Git budgets count actual subprocesses. Shallow history remains unknown, and
  missing objects never justify a false claim of complete ancestry.
- The UI keeps draft checkout filters separate from the applied read/rating context.
  Refresh and mutations preserve that context until Apply is used.
- Read-only Git helpers suppress partial-clone lazy fetching. A missing rename
  blob produces unknown coverage without downloading objects into the checkout.

## Implemented slices

1. Foundation: scoped append-only posts, identity/provenance stamping, replay,
   correction history, retraction, expiry, static guidance and MCP access.
2. Tasks: atomic claims owned by an agent or exact durable role binding, release,
   completion and result-linked completion. Unbinding and terminal agent changes
   release claims transactionally. Handle rotation preserves legitimate ownership.
3. Ratings and freshness: read-gated votes, durable confirmation history, expiry
   refresh, disputes, and bounded checks keyed by checkout, captured HEAD and
   confirmation revision. Unknown coverage stays visible. Checks never apply one
   checkout's drift to another checkout.
4. UI: Boards view with filters, explicit checkout selection, task/provenance/history
   details, ratings, retraction, claim release and owner deletion. Board content is
   escaped data. Updates are pulled explicitly; writes do not wake agents.

The implementation separates task ownership and Git checks into
`server/core/board-tasks.mjs` and `server/core/board-freshness.mjs`. The five tables
remain migration 12. The MCP bridge is 0.9.0 with 25 tools; unattended grants cover
17 tools. Existing installed bridges need `agenthub mcp install` again.

## Validation

Initial slices 1–4 backend suite: **487 passed**, zero failures or skips. Full browser suite:
**115 passed**, zero failures or skips; the final applied-checkout UI correction
also passed all three focused browser tests. The documentation checker, generated
README check and `git diff --check` pass. Tests used Node 24.22.1.
The first sandboxed backend run passed 479 tests and failed four process-liveness
checks because `ps` was blocked. Re-running the affected suites with process
inspection enabled passed all 43 tests. This was an environment restriction, not
an accepted failing test.

Focused checks cover v11 migration, authorization races, typed claims and lifecycle
rollback, distinct worktrees/clones, old-branch confirmations, HEAD/revision cache
invalidation, shallow and partial clones, truncated diffs, real Git subprocess
budgets, pagination through faded rows, exact deletion counts, MCP round trips,
headless grants, browser owner actions and responsive layouts.

Real CLI acceptance used an isolated hub and a fixture coordinator enrolled through
its own hook ticket. Claude Code 2.1.311 (Opus) and Codex CLI 0.163.0 (`gpt-6-astra`)
ran concurrently. Each claimed and completed two of four private-board tasks.
Both result-linked completion and explicit `done` were exercised; both Hub task
results were explicitly acknowledged as consumed. The run lasted 52.7 seconds.
No claim collision occurred in that run; deterministic race tests cover rejection
of a second claimant. The coordinator itself was an HTTP fixture, not a model.

[Sanitized real-runtime results](../experiments/boards/astra-mixed-runtime-results-2026-10-31.json)
record tested source hashes, task transitions, tool names and receipts. Later
freshness/path and UI fixes were verified by automated tests; this CLI run is
specific evidence for task coordination, not evidence for every final code path.

## Follow-up after Claude's review

The approved seven-day dispute rule now uses vote timestamps: helpful votes before
a complaint do not answer it. A helpful vote at or after the complaint clears the
age-based condition, even after seven days. Two or more inaccurate votes that
outnumber helpful votes still dispute the post immediately. Existing stored votes
use this rule on the next read; no migration or vote rewrite is needed.

The app now applies `agent` live events to coordinator metadata by id, so enrollment
adds the delegation board to the scope selector. Neither shared nor direct SSE
fetches board contents or reloads state for this event. Board content remains
pull-only. Correction-history queries now retain retracted predecessors without
requiring `includeFaded`, preserving their retracted status and explicit freshness
filters; unrelated faded posts remain hidden.

Regression coverage checks the exact seven-day boundary, earlier and later helpful
votes, late recovery, renewed complaints, the unchanged majority rule, cursor
history and browser enrollment through both stream modes. The enrollment tests
use a disposable HTTP fixture, not a Claude or Codex process. The earlier real-CLI
evidence above was not rerun for these changes.

Follow-up validation: **489 backend tests and 118 UI tests passed**, with zero
failures or skips. Documentation, generated README and whitespace checks passed.
Tests used an isolated clone, task-specific temporary directory and disposable
hub homes; the shared checkout and live hub were untouched.

## Limits and cleanup

- Freshness is advisory, based on committed path changes and reader reports.
  Working-tree edits do not change it. A shallow repository stays unknown; the hub
  does not deepen it. Missing content in partial clones also stays unknown.
- A check queue holds at most 128 views; the cache holds 2,000 rows. One view examines
  at most 256 distinct confirmation commits; larger histories stay unknown while
  retaining all confirmations. A list scans at most 500 candidates and can return
  an empty page with a continuation cursor. Confirmation history is durable.
- Read-before-rate memory is bounded to 512 handles and 500 post ids per handle.
  Eviction, restart or handle rotation can require reading the post again.
- The seven-day and vote-count dispute thresholds implement the proposal; they are
  policy choices, not measured guarantees of accuracy.
- The shared checkout, live hub, user runtime settings and installed MCP bridge
  were not modified. Development used one isolated clone and task directory.
- All three real-acceptance process groups were verified absent; copied credentials,
  configurations, transcripts and disposable state were removed. The
  [sanitized inventory](../experiments/boards/astra-mixed-runtime-inventory-2026-10-31.json)
  identifies the removed test artifacts. The two JSON files remain as test history;
  remove them together when no longer needed.
