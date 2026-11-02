# Implementation plan: Git branch reviews and simpler flow steps

Status: implemented, including the PR #34 review fixes and committed planning
documents, on `codex/git-branch-review-plan`. The full suite and real CLI validation
pass. The live hub has not been deployed.

Validation completed on 2026-11-01 and 2026-11-02:

- Full automated suite: 651 passed, zero failures or skips.
- Follow-up browser/execution checks after viewer cleanup: 53 passed; Git reader
  and review browser checks after restoring diff line counts: 16 passed.
- Maintained documentation checker and Git whitespace check passed.
- Isolated browser verification showed active tests in the header, run list and
  Checks tab, and a separate human findings stage with Git source/diffs.
- Disposable fixtures exercised both handoff transports, generated parallel and
  cooperative flows, shared checkout/optional worktree targeting, retries,
  stop/restart recovery, legacy-gate retirement and source-only cleanup.
- Real CLI run `883754` used a fresh Codex `gpt-6.1-sol` implementer at `xhigh`
  and Claude `opus` reviewer at `high` (resolved to `claude-opus-5-5`) in a
  temporary hub. One shared fixture checkout used a new feature branch, with
  three successive commits for implementation, test repair and review repair.
- The deliberately failing first checkpoint returned to the same Implement
  session without starting Review. Passing tests then reached Review; a real
  README finding returned to Implement, and the second review approved. Test
  results were fail/pass/pass, with the earlier failure recorded as resolved.
  The steps were Implement → Implement → Review → Implement → Review → Approved;
  the test repair stayed in the first logical round.
- Two browser clients displayed all three automatic test attempts in the header
  and Checks tab. No browser errors or stale active check remained after approval.
  Both CLI workers exited normally. The temporary hub, database, fixture and
  caches were removed; exported evidence and provider transcripts were retained,
  with the Codex test chat archived rather than deleted.

No live runs were created. PR continuation uses its head and target names in the
Branch and Base fields; there is no automatic GitHub PR lookup.

Baseline: `main` after PR #33 (`13bdc88`).

## Outcome

Every implementation-to-code-review handoff identifies a Git repository, feature
branch, target branch and committed revision. The implementer creates a new branch
for a new task, works there, and commits its changes before handing off. Subsequent
fixes add commits to that same branch. The reviewer reviews that branch against
its target; the run-start commit and a copied filesystem snapshot do not define
the review scope.

The implement/review graph becomes:

```text
Implement → Review → Your review (when enabled) → Approved
    ↑          │              │
    └──────────┴──────────────┘  findings return to Implement
```

Tests are an activity within Implement. Test repairs repeat Implement; malformed
reviews repeat Review. Your review is an explicit human stage, separate from a
blocked run or exhausted retry limit.

## 1. Pass the implementation branch to the reviewer

The handoff contains the checkout directory, feature branch, base branch and
implementation commit, plus the implementation summary and test results. Add
these fields to the existing completion handoff/history and resolve them with
Git. This is information passed between steps, not a new “code target” settings
feature or an editor for changing running workflows.

**A separate worktree is optional.** The implementer can use a feature branch in
the shared checkout. If the user selected a separate worktree, it can use that
checkout instead. Tests run in whichever checkout contains the implementation.

- Default a new task to a new `codex/<flow-id>-<run-id>` branch. The implementer
  creates it before editing. If AgentHub provisioned a new worktree/branch for
  this run, use that branch instead of asking the agent to create another one.
- An explicitly selected existing feature branch/PR is a supported continuation.
  Preserve it and its commit history. A PR supplies its head and target branches;
  a new task uses the selected repository base. Show the branch/base with the
  handoff. Never silently substitute the run-start HEAD for a PR base.
- The implementer reports the checkout it actually used with its branch and
  commit. Do not infer that directory solely from the chat's starting folder.
  Use the same handoff for tests and review; do not create a separate worktree
  unless requested through the existing workspace options.
- Before tests, resolve the reported branch and commit in that checkout. A
  missing or inconsistent Git handoff returns actionable feedback to Implement.
  Never test a fallback directory or silently switch a shared checkout's branch.
- Prompt the implementer to commit all changes belonging to the task, including
  subsequent test/review fixes. Stage only its changes; do not stage other work,
  reset, stash, switch another checkout, amend published commits, or force-push.
  An unchanged HEAD is valid when the requested fix needs no code change and the
  implementer explains why. Creating a local commit does not authorize a push.
- Non-Git folders cannot use the code implementation/review contract. Report this
  before launch; do not silently initialize a repository.

Both MCP completion and ordinary Stop-hook completion carry the same compact Git
handoff fields; the latter includes them in its final message. Validate the
reported directory, branch and commit against Git instead of guessing them from
free-form prose. Missing metadata is corrected within Implement, using its
existing session. No run replacement, new reviewer, or target-editing UI is needed.

Tests run in the implementation checkout after its commit. Record the command,
directory, start/end times and handoff commit. Do not add filesystem fingerprints,
post-test comparisons, forced cleanliness checks, or gates for concurrent edits.
These are ordinary checkout tests, not a claim of hermetic testing of a commit.

## 2. Remove the source-snapshot subsystem; review the Git branch

Give the reviewer the branch, base, checkout path, commit, summary and test
results. It reviews the feature against its base, including commits made before
the run started. Git supplies the branch diff and source; the reviewer may also
inspect local uncommitted changes and decide what they mean for its review.
AgentHub does not pause because files or a branch changed during review. Record
the commit the reviewer reports reviewing without asserting that later commits
were approved too. Keep the existing separation of implementer and reviewer roles.

The current source-snapshot subsystem is used for:

- Capturing copied source files/patches and workspace baselines.
- Serving those files to the reviewer through `agenthub_snapshot_get` and to the
  review UI's file/diff/excerpt viewer, including historical reviews.
- Comparing the checkout against the snapshot and pausing on changes or failed
  comparisons. Baseline collection currently runs when any role receives its
  first instruction, even though source capture is used by the two built-in
  implementation/review flows.

Remove that subsystem, including capture, baseline manifests, source blob storage,
comparison logic, evidence gates, snapshot MCP/API readers, UI caches/controls and
snapshot-only configuration. Replace the review viewer's source with Git diffs
and excerpts; do not maintain a second legacy source-snapshot reader. Display the
branch/base and short commit; paths/full SHAs remain expandable. Format retries
reuse their review handoff, and implementation fixes pass the updated branch.

Two different kinds of saved data stay:

- **Flow definitions saved on runs** (`flow_snapshot`): the workflow configuration
  used by that run. This prevents later flow edits from changing a running flow;
  it contains no copied source files.
- Messages/transcripts, token usage, board posts, execution/check history, and
  structured plan/review artifact revisions. None depends on source snapshots.

Historical reviews retain their text, findings and recorded Git references. When
Git can provide their source, show it; otherwise say historical source is
unavailable. Do not substitute current files or manufacture a commit for old
uncommitted content. Removing the legacy reader means old uncommitted source
copies will no longer be browsable in the app; this is the explicit tradeoff.

Include scoped cleanup for the old `workspace_snapshots`/`blob_refs` data and
`artifacts/blobs` files. Preserve unrelated flow definitions, messages and artifact
revisions. Cleanup must identify exactly what is purged and is separate from
removing the feature; implementation does not automatically delete stored data. Do not add another
automatic change-detection gate in place of snapshots. The reviewer decides how
to respond to dirty files, moved branches or unavailable commits.

## 3. Re-enter the same logical step with the relevant feedback

Implement retry handling once in the flow engine. Keep one Implement step and
one Review step in the definition, not separate hidden repair nodes in the graph.
Use the existing execution/history records to distinguish initial work, test
repair, reviewer findings, and format correction. Store the reason and feedback
on each repeat execution and select its prompt accordingly.

| Result | Action |
| --- | --- |
| Implement completes its commit | Keep Implement active while the hub runs tests |
| Tests fail | Re-enter Implement with command, cwd, exit status and failure output |
| Tests pass | Enter Review with the implementation branch and test results |
| No test command is configured | Show “No tests configured”; preserve the flow's explicit optional/required-check policy |
| Review format is invalid | Re-enter Review with format diagnostics and its original review target |
| Valid review has findings | Enter Your review if enabled; otherwise re-enter Implement with the findings |
| Valid review approves | Enter Your review if configured for every review; otherwise finish Approved |
| Owner passes findings | Re-enter Implement with the owner's kept/edited findings |
| Owner returns the review | Re-enter Review with the owner's feedback |
| Owner approves | Finish Approved, subject to the existing unresolved-test rules |

The initial “already working / empty task” option must not suppress subsequent
repair instructions. Test feedback and outstanding reviewer findings both reach
the implementer; successful repairs do not discard the implementation summary.

Keep test-repair, format-repair and substantive review limits distinct. A
format correction does not consume a code-review round. Reset the consecutive
test-repair count after a passing check and the format-repair count after valid
output; retain the configured overall review-round limit. Record each attempt
in History rather than adding nodes. Reuse the current default limits where
possible and document their counting rules explicitly.

Exhaustion or an agent's blocked result ends in a clearly labeled **Blocked**
state with its reason and remaining failures. It must not look like the normal
**Waiting for your review** stage. Do not silently launch replacement agents,
replace the run, or change the bound reviewer to recover.

## 4. Make the human stage visible

Represent **Your review** explicitly in the graph and status, using the existing
persisted gate and finding-editing UI. It is a human stage, not an agent role or
another model call. Highlight it while paused and retain the review artifact and
commit references while findings are edited.

Keep the current off / findings / every-review settings, including the existing
plan-only variants in the plan flow. Off bypasses the human stage; findings-only
bypasses a clean approval. Preserve keep/drop/edit, approve, pass-on and return
actions and their audit history. Dropping findings does not silently waive failed
tests. Unresolved checks and exhausted retries have their own clear status.

## 5. Show checks while they are running

Publish check lifecycle state before launching the command, not only its final
result. Reuse the execution's existing check-start tracking and add the current
check's label, command, cwd and start time to the public run projection. Manual
retries use the same server state, so every open client sees them.

- Run header and compact run list: **Running tests · npm test · 00:42**.
- Graph: Implement remains active, with a Testing substatus.
- Checks tab: an active attempt above prior results; command/cwd details can be
  expanded. Elapsed time updates locally between server events.
- Role indicators must not say “waiting on implementer” or “its turn” when the
  agent has finished and the hub is running checks.
- On completion, publish the result and route once. A stopped run clears the
  active indicator. A hub restart marks an interrupted attempt explicitly; it
  must neither spin forever nor be treated as a passing required check. Keep the
  run at Implement pending a check retry, without creating a repair graph node.

Streaming the entire test log is not required for this increment. The immediate
requirement is an accurate active state, command, duration and final output.

## 6. Apply the contract consistently

| Flow family | Changes |
| --- | --- |
| Implement → review | New branch/commit handoff; same-step repairs; explicit human stage; test activity |
| Plan → implement → review | Same code loop after plan approval; preserve plan review settings; return plan/format repairs to their logical steps |
| Review-only | Review an explicit existing branch/PR and base; do not create a branch or ask the reviewer to implement |
| Parallel implementation | Each alternative keeps its own branch and commits before result/comparison handoff; tests remain inside its implementation step |
| Cooperative implementation from PR #33 | One shared run branch; workers retain the existing no-concurrent-commit rule; the final integrator commits the combined work before final checks/handoff. Do not add a new independent reviewer to these flows |
| Plan/design-only and research/relay | No new Git requirement; retain their artifact/message behavior |

Extract the Git target and retry behavior as explicit flow capabilities used by
these implementations and generated child flows. Do not infer code-review roles
from labels or duplicate the policy across prompt strings. Document how custom
flows opt into the same contract. Update any existing saved user flows with the old code-review
pattern directly; do not add an upgrade-warning feature or rewrite active runs.

## 7. Implementation sequence and files

1. **Branch and commit handoff.** Extend completion/history fields and Git helpers in
   `server/integrations/git.mjs`, `server/flows/engine.mjs`, the run API in
   `server/core/hub.mjs`, and the existing workspace options in
   `ui/views/dialogs.js`. Show the branch handoff in `ui/views/runs.js`. Preserve
   the branch after each round and on stop/failure; no target-editing feature.
2. **Git-backed review.** Update `flows/implement-review.json`,
   `flows/plan-implement-review.json`, `flows/review-only.json`,
   `server/flows/evidence/review-context.mjs`, `ui/views/review-workspace.js`,
   related API/MCP context and source readers. Remove
   `server/flows/evidence/snapshots.mjs`, its dedicated blob storage and associated
   lifecycle/read APIs after replacing the viewer with Git. Test in the checkout
   reported in the branch handoff; pass that same branch to the reviewer.
3. **Logical steps and human review.** Refactor retries/gates in
   `server/flows/engine.mjs` and `server/flows/checks.mjs`, then simplify the
   built-in definitions and `ui/views/diagram.js`. Preserve execution lineage,
   delivery deduplication and findings edits. Apply shared behavior to
   `server/flows/comparisons.mjs` and `server/flows/collaborations.mjs` where their
   generated flows implement or verify code.
4. **Live check activity.** Extend check start/finish persistence and SSE run
   updates; render activity consistently in `ui/views/runs.js` and session/role
   indicators. Cover interruption, cancellation, skipped checks and manual retry.
5. **Compatibility, documentation and validation.** Update API/flow-authoring,
   running-flows and MCP docs, plus generated flow diagrams. Use existing run JSON
   and execution storage where sufficient; any necessary migration must be
   transactional and exercised on disposable fixtures. This plan does not reserve
   a migration number or prescribe a new database/table.

Retain saved flow definitions and recorded history. Handle legacy snapshot fields
and active evidence gates during upgrade: retire the obsolete gate without
fabricating approval, losing the submitted review, or replacing sessions. Resume
normal review/human routing explicitly; never start a different workflow as an
implicit migration. Old snapshot fields must not keep the removed subsystem alive.

## 8. Acceptance and validation

- A new implementation creates a feature branch and commits before review; test
  and review fixes produce new commits on that branch without touching `main`.
- A feature committed before run creation is fully included in review against
  its target. Shared-checkout and separate-worktree cases use the same contract.
- Reproduce the PR #33 mismatch: a session rooted in checkout A with work in B
  cannot silently test/review A. Its handoff must name B and the feature branch;
  both tests and review use that handoff with the existing role sessions.
- A failed test returns diagnostics to Implement and sends nothing to Review.
  Passing the repair resolves the earlier failure and allows Review exactly once.
- A malformed review returns to Review on the same Git commits without spending
  a substantive review round. Findings return to Implement with the right prompt.
- Human review off/findings/all and plan variants retain their behavior; edited
  findings reach the implementer, clean approvals bypass findings-only pauses,
  and exhaustion is visibly distinct from a human review pause.
- A deliberately slow shell check immediately appears in two browser clients,
  including the run list and Checks tab, while the implementer session is idle.
  Result, stop and hub-restart paths never leave a false running indicator.
- No code review creates source snapshots or pauses on file/branch drift. The
  Git-backed viewer works in the shared checkout and an optional separate
  worktree. Historical reviews retain their findings; unavailable source is shown
  honestly. A moved branch does not rewrite an earlier review's commit record.
- Removing source-snapshot storage/readers leaves flow-definition copies, message
  archives, plan/review artifacts, usage and boards intact. The cleanup command
  reports and removes only source-snapshot data, tested on disposable fixtures.
- Exercise both MCP and Stop-hook handoffs, mixed Claude/Codex sessions, and the
  generated parallel/cooperative implementation flows with fake runtimes first.
  Extend existing flow, check, execution, Git and browser tests rather than
  relying solely on prompt-text assertions; finish with the full suite/docs checks.
- Run a small real-session dogfood after implementation with clearly recorded
  sessions, repository/branch/base and visible check activity. Keep the chosen
  roles, models and review settings; do not substitute a separate review-only
  run. Any required desktop startup sends remain explicit.

Development fixtures use a task-specific temporary directory and `AGENTHUB_HOME`,
an inventory of owned runs/processes, and scoped cleanup. Record retained history
and soft deletion accurately. Automated validation used disposable hubs with fake
sessions; the final dogfood used two real CLI sessions in a separate disposable
hub. The live hub was not restarted or deployed. Source-copy cleanup remains an
explicit, previewable owner action.

## Review follow-up decisions (2026-11-02)

- Keep prompts requiring authors to commit their own task changes, branch/commit
  validation, same-step repairs and restart interruption handling. Do not add a
  mandatory clean-checkout check, a cleanliness setting or file-drift gates.
- Plans and designs become committed repository documents, with matching structured
  artifacts retained for routing and references. The first author creates the task
  branch; implementation continues on that branch. Reviews record the document
  commit and repository context and assess the proposal against the code.
- Fix the reviewed routing, recovery, Git reader, bridge, editor and test regressions.
  Preserve usable historical Git references before source cleanup; they do not
  reconstruct old uncommitted source copies.
- Remove the custom-flow upgrade-preview feature. The existing installation-check
  custom flow uses no removed source-evidence features and needs no update.


### Follow-up validation

- Full suite: **680 passed, 0 failed, 0 skipped**. After the final review-history
  label clarification, 13 browser regressions passed. The MCP suite passed 9 tests
  with explicit cross-run refusals for all three Git reader endpoints.
- Documentation checker and `git diff --check` passed.
- AgentHub delegation split the implementation among three Sol xhigh workers
  (`ag8606425e`, `ag13b78c55`, `aga4944cae`); all completed and exited with code 0.
- Disposable run `89d807` used a Sol xhigh planner, Sol xhigh implementer and Opus
  high reviewer. It committed the plan, approved the plan review, returned a failing
  test to Implement, passed tests before Review, returned two README findings to
  Implement, then approved. Four commits remained on one branch; the protected
  test/design files and base branch stayed unchanged. All three role processes
  exited with code 0. Two browser clients observed all three automatic checks;
  the earlier failure resolved, and the committed plan diff rendered correctly.
- Initial attempt `017ab1` failed before Codex registration because the parent
  sandbox blocked CLI initialization. The candidate hub was restarted outside that
  sandbox for the successful run; no implementation was duplicated.
- The candidate hub, database, fixture and caches were removed. Validation logs,
  screenshots, fixture patch and cleanup inventory remain under
  `/private/tmp/agenthub-pr34-review-20261102`. Remove that directory when the
  evidence is no longer needed. Delegation records and provider histories remain;
  the five Codex worker/test chats were archived, which hides rather than deletes
  them. No live flow run was created and the live hub was not restarted.
