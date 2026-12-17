# Specialist review

The `specialist-review` flow has one implementer and several read-only reviewers. Each reviewer checks one aspect of
the same Git commit, and all of them work at the same time. You make one decision per round over all their
findings, and the implementer gets one message. The flow is opt-in. No other flow changes.

[Stages](#stages) · [Parameters](#parameters) · [Reviewers](#reviewers) · [Your decision](#your-decision) ·
[When a review is missing](#when-a-review-is-missing) · [Defining your own](#defining-your-own) · [Limits](#limits)

## Stages

| Stage | Who | What happens |
| --- | --- | --- |
| **implement** | Implementer | Commits on the run's branch and ends its turn with the Git handoff. The test command runs in the working folder with HEAD at that commit. If it fails, the implementer is asked again and no reviewer is asked. |
| **reviews** | Every reviewer, in parallel | Each reviewer gets its own child run on the handed-over commit: the same folder, branch, base and commit, its own question, the implementer's report and the test results. A reviewer never sees another reviewer's review. Each answers with a `review.v1` block whose `reviewedCommit` is that commit. |
| **review-human** | You | Every finding of the round, grouped by reviewer. See [Your decision](#your-decision). |
| **finish** | | The commit is approved. Nothing is pushed or posted anywhere. |
| **exhausted** | | The round limit was reached without an approval. The run ends as failed. |

The run moves from **reviews** to the decision only after every reviewer has settled: it answered, failed, was
stopped or timed out. Until then the run page shows each reviewer's state and the parent run waits.

## Parameters

| Parameter | Default | Meaning |
| --- | --- | --- |
| `task` | required | What to implement |
| `testCommand` | detected from the repository | Runs in the implementer's checkout on the handed-over commit. A failure goes back to the implementer. If the check is skipped, the review shows why |
| `maxRounds` | `3` | Review rounds at most, at least 1. Reaching the limit ends the run as failed |
| `humanReview` | `findings` | `findings`: pause when a reviewer reports anything or a review is missing. `all`: pause after every round. `off`: send findings to the implementer and finish a clean round without pausing |
| `reviewTimeoutMin` | `30` | The timer starts when AgentHub delivers the review prompt. Queued prompts wait for delivery. `0` means no limit |
| `branch`, `base` | | The Git branch, as in [`implement-review`](running-flows.md#implement-review) |

**Awaiting delivery** means the reviewer has not received the assignment yet. The review timer has not started.
If the session cannot resume, open its **Reviewer run** link and stop that child run. Once the other reviewers finish,
choose **Retry** for the missing reviewer. AgentHub keeps the completed reviews.

Every role needs its own session. A reviewer cannot share a session with the implementer or with another reviewer.

## Reviewers

The built-in flow has two reviewers:

| Role | Looks for |
| --- | --- |
| `correctness` | Lost work, corrupt state, wrong results, races, repeated or skipped effects, broken recovery, unhandled inputs |
| `tests` | Behaviour the change adds or alters with no test, assertions that would not catch a regression, tests that pass for the wrong reason |

A reviewer must not edit, stage, commit or push anything, and must not post anywhere. A review is used only when:

- it is a valid `review.v1` block (a malformed one gets up to two format corrections inside that reviewer's own run);
- its `reviewedCommit` names the assigned commit (seven characters or more);
- its verdict is not `blocked`.

A review that names another commit, or no commit, gets one automatic correction for that reviewer alone.

## Test evidence

The round shows the commit and the test result. Tests run in the implementer's working folder, which can include local edits. When no command is available, the round is marked **Untested**. If a configured command could not run, even unanimous approval goes to **Your review** for an explicit decision.

## Your decision

The pause shows one card per reviewer: its state, its question, a link to its child run, the stored review and the
commit it reviewed. Below the cards are the findings, grouped by reviewer. Findings are never merged or removed as
duplicates: when two reviewers report the same line, you see both. Each finding has an id with its reviewer's prefix
(`correctness.F1`, `tests.F1`) and a line saying where it came from. The review workspace beside them shows the code
of the reviewed commit.

As in any review pause, you can **Keep**, **Drop** or **Edit** each finding, or **Add** your own. Your draft is saved
as you go and is the same in every tab. The decision is one of:

| Action | When | Effect |
| --- | --- | --- |
| **Send findings → Implement** | At least one finding is kept | One message to the implementer with the kept findings, grouped by reviewer, and your note. Round 2 starts from its next commit |
| **Approve commit** | Every reviewer has a valid review | The run ends approved, whatever the findings |
| **Return to implementer** | A note is written | The implementer gets your note and no findings |
| **Retry *reviewer*** | That reviewer's review is not valid | Only that reviewer is asked again on the same commit. Every valid review is kept, and so are your decisions on findings from it |

The hub accepts a decision only for the pause it was made on: the same pause, round and commit, and the latest saved
draft. A second submission of the same decision, a decision from a tab left open on an earlier pause, or a decision
made on an older draft is refused with `409` and changes nothing. Every decision is recorded on the run, and the
findings you sent are stored as a revision of the gathered review.

In the next round every reviewer sees the findings you accepted as context. A reviewer reports again only what is
still wrong.

## When a review is missing

A reviewer that timed out, failed, was never started, answered about another commit, could not produce a valid
review, or answered `blocked`, makes the round **incomplete**:

- the run pauses, even when `humanReview` is `off`;
- **Approve commit** is disabled, and the hub refuses an approval;
- the gathered review is never `approve`.

You can retry the affected reviewer, send the valid findings you keep to the implementer, or return the work with a
note. Timeouts and failures are not retried automatically.

## Defining your own

A flow is a specialist review when it has a `specialists` object:

```json
{
  "specialists": {
    "reviewers": [
      { "role": "security", "prefix": "sec", "question": "Can untrusted input reach a shell, a file path or a query?", "evidence": "Point at the exact line." }
    ]
  }
}
```

- 1–6 reviewers, each with a role of the flow and a `question`. `evidence` is optional and is added to the
  reviewer's prompt. `prefix` (1–12 letters, digits, `-` or `_`) defaults to the role.
- The flow needs `git: { "mode": "implementation", "role": "<implementer>" }`, and the implementer cannot be a
  reviewer.
- It needs the steps `implement`, `reviews` (with `parallel: true`), `review-human` (a human stage), `finish` and
  `exhausted`. Bound the rounds with `maxVisits` on `reviews` and name `onExhausted`.
- `{{specialists.round}}`, `{{specialists.commit}}`, `{{specialists.feedback}}` (the findings you sent) and
  `{{specialists.returned}}` (set when you returned the work with a note) are available in the implementer's prompts.
- `specialists` cannot be combined with `comparison` or `collaboration`.

See [`flows/specialist-review.json`](../flows/specialist-review.json).

## Limits

- Only the hook and message handoff. A run with `artifacts: "mcp"` is refused.
- **Advance** and **Swap roles** are not offered. The hub refuses them for this flow.
- Your Keep, Drop and Edit decisions on a retried reviewer's earlier findings are not carried over to its new review.
- AgentHub starts fresh CLI reviewers in the Codex read-only sandbox or Claude plan mode. Desktop and existing sessions retain their own settings and receive explicit instructions to leave files untouched.
