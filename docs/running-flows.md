# Running flows

How to start a flow, follow it, and review what it produced. To write your own flow, see [Flow authoring](flow-authoring.md).

[Concepts](#concepts) · [Built-in flows](#built-in-flows) · [Start a run](#start-a-run) · [Follow a run](#follow-a-run) · [Checks](#checks) · [Review a run](#review-a-run) · [Parallel alternatives](#parallel-alternatives) · [What is kept](#what-is-kept)

## Concepts

| Term | Meaning |
| --- | --- |
| **Flow** | A runbook definition: roles, parameters, steps and checks |
| **Run** | One execution of a flow, with its own frozen copy of the definition |
| **Role** | A part in the flow, played by one session |
| **Step** | One instruction to one role; the role's turn-final message answers it |
| **Check** | A test after a step: a shell command, regex, LLM judgement, git status or schema |
| **Route** | How the run picks the next step from the answer and the checks |
| **Gate** | A pause that waits for you |
| **Artifact** | A plan, review or design in a fixed JSON format, stored as an immutable revision |

## Built-in flows

### implement-review

The implementer works; automated tests pass before the reviewer reviews the real diff. Failed tests go straight back to the implementer within **Implement**, including after review fixes. The reviewer is only asked to review once the checks pass (or no test command is configured).

![The implement-review flow](assets/flow-implement-review.svg)

| Parameter | Default | Meaning |
| --- | --- | --- |
| `branch` | empty | Continue an existing feature branch, or create a new task branch |
| `base` | repository default | Target branch for the review |
| `task` | empty | Task for the implementer. Leave empty if it is already working. |
| `testCommand` | auto-detected | Shell check in the implementer's folder after each of its turns |
| `maxRounds` | `5` | Substantive review rounds before Blocked |
| `postToGithub` | `false` | Ask the reviewer to post the review on the pull request with `gh` |
| `humanReview` | `off` | `off`, `findings` or `all`. See [Pause for your review](#pause-for-your-review). |

The reviewer can answer in plain text with a verdict line containing `APPROVED`, `LGTM` or `CHANGES REQUESTED`, or with a `review.v1` block.

### plan-implement-review

Agree a committed plan document and matching structured artifact first, then implement it with reviewed increments on the same branch. Implementation and review fixes use the same test repair loop as `implement-review` before code review.

The planner's folder selects the Git repository, unless the run's workspace settings select it. The implementer must work in that same repository, either in the shared checkout or an optional worktree; a planner in an unrelated repository will select the wrong target.

![The plan-implement-review flow](assets/flow-plan-implement-review.svg)

| Parameter | Default | Meaning |
| --- | --- | --- |
| `branch` | empty | Continue an existing feature branch, or create a new task branch |
| `base` | repository default | Target branch for the review |
| `task` | required | The task |
| `design` | empty | Additional design context |
| `designFile` | empty | Repository path of the approved design to read |
| `planFile` | `docs/plans/{{run.id}}.md` | Repository path to write and commit the plan; the hub substitutes the run ID at startup |
| `testCommand` | auto-detected | Shell check after each implementer turn |
| `planRounds` | `3` | Plan review rounds |
| `maxRounds` | `4` | Code review rounds |
| `humanReview` | `off` | `off`, `plan-findings`, `plan-all`, `findings` or `all` |

The hub validates formats and routes on verdicts. No model judges the content.

### design-review

An architect writes and commits a solution design document; the reviewer reads that commit and challenges the design against the repository until approval. Product code remains unchanged during design.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `task` | required | What to design |
| `context` | empty | Context, constraints, prior decisions |
| `designFile` | `docs/designs/{{run.id}}.md` | Repository path to write and commit the design; the hub substitutes the run ID at startup |
| `branch` | empty | Continue an existing feature branch, or create a new task branch |
| `base` | repository default | Target branch for the review |
| `maxRounds` | `3` | Design review rounds |
| `humanReview` | `off` | `off`, `findings` or `all` |

The approved design stays in Git and as a structured artifact on the run. Start `plan-implement-review` on that branch and supply its path in `designFile`; the planner reads the file directly. Each repair updates the document and its matching artifact and adds a commit.

### review-only

One session reviews a branch or pull request once. The run ends as `approved` or `changes-requested`. A failed check holds an approval at a [check gate](#checks).

| Parameter | Default | Meaning |
| --- | --- | --- |
| `cwd` | reviewer's folder | Repository or worktree to review |
| `base` | repository default | Base branch to diff against |
| `branch` | current branch | Existing feature branch to review |
| `focus` | `correctness, tests, regressions` | What to focus on |
| `testCommand` | auto-detected | Shell check after the reviewer's turn |

### ping-pong

Two sessions alternate: every final message goes to the other as its next instruction. From the second turn on, a message starting with `DONE` or `STOP` ends it.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `task` | empty | Shared task, sent to the first role |
| `maxExchanges` | `10` | Exchange limit |

### relay

Each session's final message reaches the other as context at its next turn. If several queue up, only the newest arrives. Existing sessions are not woken or held. Fresh CLI roles are held, so a message reaches them at once.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `maxMessages` | `50` | Stop after this many forwarded messages per side |

### parallel-research and parallel-implementation

See [Parallel alternatives](#parallel-alternatives).

### specialist-review

Two specialists review the same commit in parallel, one for correctness and one for test coverage. You decide which findings to send back in one message. See [Specialist review](specialist-review.md).

| Parameter | Default | Meaning |
| --- | --- | --- |
| `branch` | empty | Continue an existing branch or create one for the task |
| `base` | repository default | Base for the review diff |
| `task` | empty | The implementation request. Leave empty for a session already working. |
| `testCommand` | auto-detected | Shell command to run in the implementer’s checkout before review |
| `maxRounds` | `3` | Maximum rounds of specialist review |
| `humanReview` | `findings` | Pause for findings, always (`all`) or only for issues that require intervention (`off`) |
| `reviewTimeoutMin` | `30` | Timeout per reviewer in minutes. Zero disables the timeout. |

### brainstorm

A coordinator poses a question to 2–12 participants. In every round all participants answer at the same time,
each in its own child run. The coordinator then synthesizes the round and either asks for another round,
saying what it must address, or declares the discussion converged and writes a `plan.v1` plan. Nobody touches files.

| Stage | Who | What happens |
| --- | --- | --- |
| **brief** | Coordinator | Writes the brief every participant receives |
| **workers** | 2–12 participants | One child run each per round. From round 2 the prompt carries the synthesis and the contributions of the round before |
| **synthesize** | Coordinator | Gets the round's contributions; starts its answer with `CONVERGED` or `ANOTHER ROUND` |
| **plan** | Coordinator | Writes the plan that follows from the discussion |
| **done** | | The plan is stored on the run |

| Parameter | Default | Meaning |
| --- | --- | --- |
| `task` | required | The question |
| `context` | empty | Context, constraints, prior decisions |
| `rounds` | `3` | Rounds at most, at least 1; at the limit the coordinator writes the plan |

The rules of [Parallel alternatives](#parallel-alternatives) apply: every role needs its own session, fresh roles start
read-only, **Retry** asks a stopped participant again, and stopping the parent stops its children. The run page lists
the earlier rounds with a link to every contribution.

### cooperative-coordinator and cooperative-board (experimental)

Both flows split an implementation across 2–12 workers in one shared folder or
shared worktree. A planner creates or adapts a structured task list with file
ownership, dependencies and verification. Boards and MCP bridge 0.13.0 are required.
After updating AgentHub, run `agenthub mcp install` to refresh copied bridges and
restart their client connections. Older bridges omit Git completion metadata.
A Claude planner runs in auto mode: plan mode cannot call the MCP tools.

The planner and final integrator must hand off the selected shared checkout.
A handoff from another checkout is rejected and returned for correction before
workers start or verification runs. Choose a shared worktree at run startup if
needed; individual roles cannot relocate the run independently.

In `cooperative-coordinator`, a coordinator assigns tasks before the workers start
and returns for final integration. It does not supervise workers during their turns.
In `cooperative-board`, workers choose ready tasks from the private run board;
worker 1 performs final integration after all worker turns finish.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `task` | required | Shared implementation task |
| `design` | empty | Existing plan or context for the planner |
| `testCommand` | auto-detected | Required final shell check; verification fails if no command can be found |
| `maxWorkerRounds` | `8` | Worker rounds, from 1 to 32; no progress stops the run early |

Workers must claim a ready task before editing. Claims reject conflicting file
ownership, unfinished dependencies and wrong assignments. These rules coordinate
cooperating agents; they do not prevent filesystem writes. Final approval requires
a structured review and passing tests. See [Cooperative experiments](api.md#cooperative-experiments)
for failure handling, recovery and current limits.

**How the test command is detected.** When `testCommand` is empty, the hub looks in the role's folder:

| Found | Command |
| --- | --- |
| `package.json` with a `test` script | `npm test`, `pnpm test`, `yarn test` or `bun run test`, by lockfile |
| `Cargo.toml` | `cargo test` |
| `go.mod` | `go test ./...` |
| `pytest.ini`, `pyproject.toml`, `setup.cfg` | `pytest -q` |
| `mix.exs` | `mix test` |
| `Gemfile` with `spec` or `test` | `bundle exec rspec` or `bundle exec rake test` |
| `Makefile` with a `test:` target | `make test` |

If nothing matches, the check is skipped, except in cooperative flows, whose final verification fails.

## Start a run

Press **Start a run** in the top bar, or `Cmd/Ctrl-K` and choose *Start a run…*. On the **Flows** page the button reads *Start this flow* and starts the flow on screen.
The API equivalent is [`POST /api/runs`](api.md#start-a-run).

The form asks for the flow, then the task, then where fresh sessions work, who plays each role, and the options: the other parameters, hold and artifact handoff.
A flow may leave its task optional for a session that is already at work. A fresh first role needs one, because it has nothing else to go on.

**Run again** on an ended run opens the form filled in from that run: its parameters, its workspace mode and how each role was started.
Worktree branches are new every time, and a role bound to a session the hub has dropped starts fresh.
Closing the form with something typed asks before discarding it.

### Roles

Each role is either started fresh or bound to a session you have.

| Choice | Behaviour |
| --- | --- |
| **Fresh session** | The hub starts a process, or gives you a deep link, and binds the session when its first hook arrives. *Start with* picks the provider. |
| **Existing session** | A live or inactive session plays the role. It can only be in one active run. |

**Providers for fresh roles**

| Provider | Starts | Permissions |
| --- | --- | --- |
| `claude-cli` | `claude -p --session-id <uuid> …` | `auto` (default), `acceptEdits`, `plan`, `dontAsk` or `manual`. `bypassPermissions` is refused. |
| `codex-cli` | `codex exec --json …` | `workspace-write` or `read-only`. By default the sandbox set in `~/.codex/config.toml`, if allowed, else `workspace-write`. `danger-full-access` is refused. |
| `codex-app` | `codex://threads/new?path=…&prompt=…` on the run page; you press Send | The app's own settings and model |
| `claude-desktop` | `claude://code/new?folder=…&q=…` on the run page; you press Send | The app's own settings and model; it asks you to confirm the folder |

The model picker offers your configured default, models known on this machine, or any model id.
Each fresh CLI role also has a **Reasoning effort** picker: `low`, `medium`, `high`,
or `xhigh`, plus `max` for Claude. **Default — CLI setting** leaves the CLI's effort
setting unchanged. Choices are kept separately for each role and provider while
the wizard is open. The selected model must support the requested effort.
Desktop and existing sessions keep their own settings. Explicit choices appear
as **Requested reasoning effort** in the role's **Launch details**.

**Claude permission modes**

| Mode | Effect |
| --- | --- |
| `auto` | Claude Code's classifier-reviewed mode. Routine commands such as `npm test` run unattended, and risky ones are refused. |
| `acceptEdits` | An unattended session is denied every shell command your settings do not allow, such as `npm test` |
| `plan` | Read-only |
| `dontAsk` | Calls that would need approval are denied unless preapproved |

**Codex sandbox.** Codex always gets an explicit `--sandbox`, so neither its config nor a profile can widen it. `--dangerously-bypass-hook-trust` only lets the hub's inline hooks run.

**Desktop roles.** A role registers only if the app's hooks are installed and allowed. The hub cannot stop the app's thread, even when startup fails.

The startup prompt tells the role to set its working folder to the requested path
in its first turn, before replying READY. If the app cannot switch from its scratch
workspace, select the requested folder manually and use the workspace check below
to continue the paused run.

If the app opens a different folder, the run pauses. After Claude switches folders
at the end of a turn, AgentHub picks up the new folder from its live session registry;
another prompt is not required. **Retry workspace check** rereads that registry
immediately and continues with the same sessions when the folders match. If they
still differ, the pause shows the latest reported folders.

**How startup works**

- The run shows `starting` until every launched role has registered. Its first turn ends with READY and is never routed.
- A process that cannot start, exits early or stays silent fails the run, and everything the run launched is stopped.
- The limits are `AGENTHUB_LAUNCH_TIMEOUT_SECONDS` (120) and, with a desktop role, `AGENTHUB_ASSISTED_LAUNCH_TIMEOUT_SECONDS` (900).
- A role's log file, pid and resume command are under *Launch details* on the **Roles** tab.

**Holding between steps**

| Role | Between steps |
| --- | --- |
| Fresh CLI role | Its Stop hook stays open, so the one-shot CLI keeps running |
| Existing session | Goes idle, and you can keep typing in it. It shows *Waiting for partner*. Start the run with `hold` to keep its Stop hook open instead. |
| Desktop app role | Not held; the app keeps its thread open. With `hold`, it is held like an existing session. |

**An inactive session as a role.** The hub does not resume it. Its instructions queue up and arrive when that same session resumes, and an alert says it is inactive.

### Workspaces

Where fresh roles work. Existing sessions always keep their own folders.

| Mode | API value | Trees | Roles see each other's changes? |
| --- | --- | --- | --- |
| Existing folder | `folder` | None | Yes, uncommitted changes included |
| New shared worktree | `shared-worktree` | One for all fresh roles | Yes, as they make them |
| Worktree per role | `role-worktrees` | One per fresh role | Only after a merge, a cherry-pick or a handed-over patch |

- The wizard shows the repository, base, branches and paths before launch.
- Default branch: `codex/<flowId>-<suffix>`; per role, `<branch>-<role>`.
- Trees go to `<main checkout>/.worktrees/<branch with / as ->`.
- Trees hold the committed base, not uncommitted changes of a checkout.
- The hub never removes, force-removes or merges a run's trees or branches.

### Artifact handoff

How roles hand plans, reviews and designs over.

| Option | API value | How it works |
| --- | --- | --- |
| In the message (default) | `message` | The role ends its turn with a fenced JSON block |
| Through the MCP server | `mcp` | The role publishes with [`agenthub_artifact_publish`](mcp-tools.md#agenthub_artifact_publish) and finishes with [`agenthub_step_complete`](mcp-tools.md#agenthub_step_complete). Later prompts name artifacts by id. |

In an MCP run, each role gets a one-use enrollment token in its first prompt. Its first instruction is held until it has connected and probed. *Reissue enrollment* on the **Roles** tab sends a fresh token.

## Follow a run

The header shows status, step, actions and each role's state. The tab bar under it stays at the top while its panel scrolls:

| Tab | Shows |
| --- | --- |
| **Messages** | The conversation, with *Latest reply* to jump past tool calls. A **Transcript** switch shows the cached transcript. |
| **Roles** | Each role's provider, model, state and *Launch details* |
| **Usage** | Tokens and estimated cost: this run, session lifetime, shared hub overhead |
| **Task** | The hub's summary of the task, and the whole original prompt |
| **Checks** | What needs you, then every recorded round |
| **Parameters** | The values the run started with |
| **History** | The latest 500 events |
| **Flow** | The frozen definition as a diagram |

**Actions**

| Action | Effect | When |
| --- | --- | --- |
| **Swap roles** | Exchange two role bindings | Running runs |
| **Advance** | Move to any step now; unresolved failures still block a successful end | Running or paused runs |
| **Stop run** | End the run and release holds. Launched CLIs finish their turn and exit. They are killed only while the run is starting, or in a comparison run. | Any active run |
| **Message a role** | Send a note to a role's session; routing does not change | Running or paused runs |

`POST /api/runs/:id/delete` stops and hides a run. Its archive stays. There is no button for it.

If input is already queued when a role finishes its turn, its Stop hook delivers that input and the flow stays on the same step. Routing waits for the role's next answer.

## Checks

| Type | Passes when | Judges |
| --- | --- | --- |
| `shell` | The command exits 0 | The folder as it is at that moment |
| `git-clean` | `git status --porcelain` is empty | The folder as it is at that moment |
| `regex` | The final message matches | The recorded turn |
| `llm` | The hub's model says it passes; skipped with the LLM off | The recorded turn |
| `schema` | The final JSON block follows its schema | The recorded turn, or the published revision |

**On the Checks tab**

| Control | Effect |
| --- | --- |
| **Retry** | Run the check again as a new attempt. The run is not routed or reopened. |
| **Waive** | Accept one failed attempt with a reason |
| **Run again on current code** | Re-run a command check from the history in its recorded folder against the current files, recording the current HEAD when available. A later commit does not block this manual retry. This never changes the run's outcome or its recorded review commit. |

**Rules**

- In `implement-review` and `plan-implement-review`, failed implementation tests return
  to the same implementer with the command, folder, exit status and output tail.
  Three repair repeats are allowed within Implement; another failure ends Blocked. A pass on the last attempt still
  proceeds to review. Test repairs do not consume review rounds.
- `parallel-implementation` already repairs each worker's failed tests independently (two repair visits), before its result is ready for comparison. `review-only` has no implementer: a failing check holds approval for the user to resolve, without asking its reviewer to edit.
- Built-in changes apply to new runs. Existing runs keep their frozen flow definition; custom flows retain their own check routes.
- A failure stays open until a later pass of the same check, in the same folder with the same command, or a waiver.
- An optional schema check (`strict: false`) that finds no block also closes that role's format failure, as `accepted`.
- A format failure offers no Retry: the role has to send a corrected block.
- A successful end with an open failure does not end the run. It pauses at a **check gate**. Once nothing is open, press **Continue**.
- Only a successful end waits. Outcomes `failed`, `changes-requested` and `stopped` are not held.

## Review a run

### Pause for your review

Set `humanReview` when you start the run.

| Value | Pauses on | Flows |
| --- | --- | --- |
| `off` | Nothing | All three |
| `findings` | A review that is not an approval, or has items | All three |
| `all` | Every review | All three |
| `plan-findings` | Plan reviews with findings | `plan-implement-review` |
| `plan-all` | Every plan review | `plan-implement-review` |

The "all three" flows are `implement-review`, `plan-implement-review` and `design-review`.

**At a pause**

| Control | Effect |
| --- | --- |
| **Keep** / **Drop** | Decide on a finding; reversible until you submit |
| **Edit** | Change a finding |
| **Add an item** | Add your own finding |
| Note | Your note, appended to the review and shown to the role that gets the next step |
| **Pass on** | Send the kept findings and route on the verdict |
| **Approve** | Select the approval route; failed checks still block the end |
| **Return** | Ask the reviewer to revise, with your note |

The reviewer's original stays in the run beside what you passed on. A paused run raises no stall alert and survives a restart. Stop and Advance still work.

### Git branch handoff

Code flows require an existing Git repository. A new task gets a new feature
branch, by default `codex/<flow-id>-<run-id>`; the implementer creates it before
editing. Select an existing feature branch to continue a PR and specify its target
in **Base branch**. A separate worktree remains optional. A provisioned worktree
already has its branch; shared-checkout runs use a branch in that checkout.

The implementer commits its task changes and reports `{ cwd, branch, base, commit }`
in the MCP completion's `git` field or a final fenced `git-handoff` JSON block.
The hub validates that handoff before running tests in the reported directory.
It never silently tests the chat's original folder or switches a shared checkout.
A local commit does not authorize a push. Other work must not be staged or reset.

Tests stay inside Implement. Failure returns command, directory, exit status and
output to the same implementer. Passing tests advance to Review, which gets the
same Git branch and commit. Invalid review format repeats Review; findings repeat
Implement, through **Your review** when enabled. Test and format repairs each allow
three repeats by default, independently of substantive review rounds. Passing the
corresponding check resets its consecutive repair counter. Generated workers use
their configured limits. History records every attempt; the graph keeps one node
per logical step. Exhaustion ends **Blocked**, separate from **Your review**.

While a command runs, the run header, list and Checks tab show **Running tests**,
the command and elapsed time. Implement stays active with a Testing substatus.
No configured optional command is shown as **No tests configured**. A restart
marks interrupted checks failed with an unknown result; retry them in Checks and
continue. Failed retries return to Implement. Stopping clears the active indicator.

Reviews cover the feature branch against its base, including commits predating
the run. Source comes from Git, without copied files or a change-detection pause.
The reviewer may inspect local edits and decide what they mean. A review can record
`reviewedCommit`; later commits are not implicitly approved. Historical findings
remain available even if their Git source is no longer accessible.

### Review workspace

At a review pause, the run page shows the findings beside the code. Finished reviews reopen from the Artifacts section with *Open review*.
While a review is on screen the list of runs steps aside, so the diff has the width; *Show runs* in the top bar brings it back for that run.

| Source | Content |
| --- | --- |
| **Reviewed revision** (default) | The recorded Git commit against its base |
| **Live workspace** | The folder as it is now; read once and again only on *Refresh* |

**What it offers**

- A file rail: tree or list, filter, status, line counts, viewed marks.
- Unified or side-by-side diffs with syntax colouring.
- *Fold whitespace*, expandable context and *Expand all*.
- Patches that load per file as you scroll, so a large change costs only what you open.
- Findings pinned to their lines, with severity and kept or dropped filters.

Plan and design reviews show their committed documents and repository context through the same Git viewer. A review without an accessible Git handoff says historical source is unavailable. Live workspace is an explicit alternative; it is never substituted automatically.

**Keyboard**

| Key | Action |
| --- | --- |
| `j` / `k` | Next or previous file |
| `n` / `p` | Next or previous hunk |
| `]` / `[` | Next or previous finding |
| `v` | Mark the file viewed |
| `x` | Fold the file |
| `u` | Unified or split |
| `w` | Fold whitespace |
| `t` | Tree or list |
| `/` | Filter files |
| `?` | Show the shortcuts |

`]`, `[`, `v`, `x` and `/` need focus inside the workspace or the findings column. Elsewhere, `[` toggles the sidebar and `/` focuses the view's search.

**Drafts.** What you type at a pause is saved on the hub as you go, so a reload or a second tab finds it. Two tabs editing one review get *This review was edited elsewhere*, with *Use theirs* and *Keep mine*, instead of overwriting each other.

## Parallel alternatives

`parallel-research` and `parallel-implementation` run independent workers on one task, then wait for your choice.
[`brainstorm`](#brainstorm) runs the same workers once per round and ends in a plan instead of a choice.

![A coordinator briefs workers, compares their results and waits for your choice](assets/flow-parallel.svg)

| Stage | Who | What happens |
| --- | --- | --- |
| `brief` | Coordinator | Writes the shared brief |
| `workers` | 2–12 workers | One child run each, concurrently; results are not relayed between workers |
| `compare` | Coordinator | Gets all results and check outcomes once every child settles |
| `choice` | You | Choose a successful alternative |
| `done` | | The choice is recorded |

| Parameter | Flows | Meaning |
| --- | --- | --- |
| `task` | Both | Required |
| `criteria` | Both | Comparison criteria |
| `testCommand` | Implementation | Tests; a failing child gets up to two repair turns |

**Rules**

- Each worker can have a label and up to 20,000 characters of extra instructions.
- Every role needs its own session. Implementation workers need separate folders, so the wizard defaults to *Worktree per role*.
- Fresh research and brainstorm roles start read-only: a Codex role gets the read-only sandbox, a Claude role plan mode, or auto in an MCP run, where plan mode cannot call the bridge.
- Selecting an alternative records your decision and keeps its files. It never merges.
- The coordinator's brief goes to each worker verbatim. Existing sessions keep their folders, and may start from different revisions.
- **Retry** sends a stopped or failed worker's session a new assignment, keeps finished peers and regenerates the report. An inactive session must be resumed.
- Stopping the parent stops its children. Stop a child to cancel one alternative.
- Swap and Advance are refused on the parent.
- A restart keeps children and results, and launches no duplicate workers.

## What is kept

| Data | Guarantee |
| --- | --- |
| **Messages** | Every prompt, reply, tool call and delivery is written to `state.db` in full. They survive forgetting the session and deleting the run. |
| **Transcripts** | A best-effort copy for sessions bound to a run. Entries the CLI never flushes are lost. |
| **Artifacts and Git references** | Artifact revisions and review commit references are kept when a run is deleted; source remains in Git |
| **Run definition** | A frozen copy, taken at start; later edits to the flow do not touch it |

**Usage figures**

- Totals come from the direct session's transcript. Claude subagent files and Codex helper threads are excluded.
- Cost is an estimate at API rates, not a subscription charge. A missing price stays unavailable.
- A run's share uses binding time windows and is labelled partial.

Details are in the API reference: [Run archive](api.md#run-archive) and [Usage accounting](api.md#usage-accounting).
