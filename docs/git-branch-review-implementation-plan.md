# Implementation plan: Git branch reviews and simpler flow steps

Status: proposed; this PR contains the plan only. Runtime implementation follows
review of this document.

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

## 1. One Git target for implementation, tests and review

Add a small run-level code target, separate from the agent session's starting
folder. Proposed fields are `repository`, `worktree`, `branch`, and `baseRef`.
Each completed implementation handoff records `headCommit`, resolved
`baseCommit`, and `mergeBase` alongside the existing execution. Store Git
references and SHAs, not copies of source files.

- Default a new task to a new `codex/<flow-id>-<run-id>` branch. The implementer
  creates it before editing. If AgentHub provisioned a new worktree/branch for
  this run, use that branch instead of asking the agent to create another one.
- An explicitly selected existing feature branch/PR is a supported continuation.
  Preserve it and its commit history. A PR supplies its head and target branches;
  a new task uses the selected repository base. Show the resolved target in the
  start dialog and run. Never silently substitute the run-start HEAD for a PR base.
- Use the configured worktree throughout. It may be the shared checkout or a Git
  worktree; worktrees are optional. Existing desktop/CLI sessions can keep their
  identity. An agent's command-level working directory is not enough to update
  the run target.
- Provide an explicit **Edit code target** action/API on an existing run. It can
  update the workspace/branch/base without replacing sessions or starting another
  run. Validate that the directory is a Git checkout and the branch exists there.
  Apply it between executions; if a review already started, explicitly return to
  Implement for a new handoff and checks rather than relabeling an old result.
- Before tests, verify that the configured feature branch is checked out in the
  configured worktree and resolve its actual HEAD. A wrong directory, detached
  HEAD, missing branch, or work on the target branch returns actionable setup
  feedback to Implement. Never test a fallback directory.
- Prompt the implementer to commit all changes belonging to the task, including
  subsequent test/review fixes. Stage only its changes; do not stage other work,
  reset, stash, switch another checkout, amend published commits, or force-push.
  An unchanged HEAD is valid when the requested fix needs no code change and the
  implementer explains why. Creating a local commit does not authorize a push.
- Non-Git folders cannot use the code implementation/review contract. Report this
  before launch; do not silently initialize a repository.

Both MCP completion and ordinary Stop-hook completion use this same target
resolution. The final prose is a summary, not the authority for deciding which
directory to test. If the agent needs a different worktree, it must arrange an
explicit target update instead of moving work without telling the run.

Tests run in the selected worktree after the implementation commit. Record their
command, working directory, start/end times and handoff commit. These remain
working-tree checks, not a claim of hermetic testing of a commit. Do not add tree
fingerprints, post-test file comparisons, or gates for concurrent edits.

## 2. Review Git changes; remove snapshots from new code reviews

The review instruction names the repository/worktree, feature branch, target
branch, resolved head and base commits, implementation summary, and test results.
The reviewer reads the committed branch diff, equivalent to
`git diff <baseCommit>...<headCommit>`, and reads source at `headCommit` when exact
line content matters. This includes feature commits made before the run started.
It does not require the reviewer to check out the branch or share the
implementer's session folder. Only the implementer edits the implementation.

Replace the new-review snapshot source in the review UI with Git-backed file
lists, patches and excerpts for those commits. Findings refer to paths and lines
at that head. Display branch/base and a short commit in the run; technical paths
and full SHAs remain expandable.

- Stop creating custom source snapshots for the updated code-review flows.
- Remove snapshot MCP instructions and the snapshot/file-drift gate from those
  flows. A branch can move while a review runs; the response records the commit
  reviewed and is not described as approval of later commits. Do not add a new
  automatic drift gate to replace the old one.
- After implementation fixes, create the next Git handoff and review the updated
  branch. Review-format retries keep the original commit references.
- Keep historical snapshot readers available for old recorded runs. Existing
  blobs, reviews and findings remain readable; no automatic deletion or database
  backup is part of this change. Document scoped cleanup separately.
- If a referenced Git commit is no longer available, show that fact and permit
  an explicit fetch/review retry; never substitute current files as historical
  evidence. Git history rewriting is not a recovery mechanism.

Structured plan/review artifacts remain useful and stay supported. Removing
source snapshots does not remove those artifacts or the findings editor.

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
| Tests pass | Enter Review with the Git target and test results |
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
flows opt into the same contract. Audit saved user flows with the old code-review
pattern and provide a previewable upgrade; do not rewrite active runs or stored
user definitions silently.

## 7. Implementation sequence and files

1. **Git target and commit handoff.** Extend the run contract and Git helpers in
   `server/integrations/git.mjs`, `server/flows/engine.mjs`, the run API in
   `server/core/hub.mjs`, and `ui/views/dialogs.js`. Add explicit target editing
   and show it in `ui/views/runs.js`. Make session selection independent of the
   code target. Preserve the branch after each round and on stop/failure.
2. **Git-backed review.** Update `flows/implement-review.json`,
   `flows/plan-implement-review.json`, `flows/review-only.json`,
   `server/flows/evidence/review-context.mjs`, `ui/views/review-workspace.js`,
   related API/MCP context and source readers. Keep historical snapshot access in
   `server/flows/evidence/snapshots.mjs`; remove its invocation from new code
   review handoffs. Pass the same target to tests and review.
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

Old active runs retain their frozen definitions and recorded review semantics.
New runs use the revised definitions. Historical run rendering supports both.
Upgrading an old active run, if offered, must be explicit and preserve sessions;
never stop it and start a different workflow as an implicit migration.

## 8. Acceptance and validation

- A new implementation creates a feature branch and commits before review; test
  and review fixes produce new commits on that branch without touching `main`.
- A feature committed before run creation is fully included in review against
  its target. Shared-checkout and separate-worktree cases use the same contract.
- Reproduce the PR #33 mismatch: a session rooted in checkout A with work in B
  cannot silently test/review A. An explicit target update to B retains both
  existing sessions and subsequently tests/reviews B.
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
- New code reviews create no source snapshot blobs and cannot pause on snapshot
  drift. Historical snapshots still render. A moved branch does not rewrite which
  commit an earlier review covered.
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
and soft deletion accurately. This plan PR starts no hub, launches no agents,
changes no live database, and contains no runtime implementation.
