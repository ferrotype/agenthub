# Flow authoring

How to write your own flow. To run one, see [Running flows](running-flows.md).

[Quick example](#quick-example) · [Where flows live](#where-flows-live) · [Flow fields](#flow-fields) · [Steps](#steps) · [Routing](#routing) · [Checks](#checks) · [Templates](#templates) · [Artifacts](#artifacts) · [Gates and evidence](#gates-and-evidence) · [Comparison flows](#comparison-flows)

## Quick example

Save this in the UI (**Flows**, then *New flow*), or as `fix-and-check.json` in `<AGENTHUB_HOME>/flows`:

```json
{
  "id": "fix-and-check",
  "name": "Fix and check",
  "description": "Fix a bug, run the tests, ask a second session to confirm.",
  "roles": {
    "fixer": { "label": "Fixer", "hint": "the session that writes the code" },
    "checker": { "label": "Checker", "hint": "prefer the other tool" }
  },
  "params": {
    "task": { "type": "text", "label": "What to fix", "required": true },
    "testCommand": { "type": "text", "label": "Tests", "default": "" },
    "maxRounds": { "type": "number", "label": "Max rounds", "default": 3 }
  },
  "checks": {
    "tests": {
      "type": "shell",
      "label": "Tests pass",
      "command": "{{params.testCommand|auto.testCommand}}",
      "cwd": "{{roles.fixer.cwd}}",
      "skipIfEmpty": true
    }
  },
  "steps": [
    { "id": "fix", "role": "fixer", "label": "Fix", "prompt": "{{params.task}}", "checks": ["tests"], "next": "confirm" },
    {
      "id": "confirm",
      "role": "checker",
      "label": "Confirm",
      "prompt": "Check this fix. Start your reply with OK or NOT OK.\n\n{{message}}\n\nChecks:\n{{checks}}",
      "maxVisits": "{{params.maxRounds}}",
      "onExhausted": "gave-up",
      "route": { "verdict": [{ "pattern": "^\\s*OK\\b", "to": "done" }], "default": "again" }
    },
    { "id": "again", "role": "fixer", "label": "Fix again", "prompt": "The checker says:\n\n{{message}}", "checks": ["tests"], "next": "confirm" },
    { "id": "done", "role": "fixer", "label": "Confirmed", "terminal": true, "outcome": "approved" },
    { "id": "gave-up", "role": "fixer", "label": "Needs a human", "terminal": true, "outcome": "failed" }
  ]
}
```

## Where flows live

| Location | Content |
| --- | --- |
| `flows/*.json` | Built-in flows; read them as examples |
| `<AGENTHUB_HOME>/flows/<id>.json` | Your flows |

| How to save | Detail |
| --- | --- |
| UI | **Flows**, then *New flow* |
| API | [`PUT /api/flows/:id`](api.md#flows) |
| File | Loaded when the hub starts; files that fail validation are skipped and logged |

A flow with the same id as a built-in replaces it. Built-ins cannot be deleted. A run keeps a frozen copy of its definition.

## Flow fields

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | 1–64 letters, digits, dashes or underscores, starting with a letter or digit |
| `name` | yes | Display name |
| `description` | | One line for the UI |
| `roles` | yes | `{ <role>: { label, hint } }`, at least one |
| `params` | | `{ <name>: <parameter> }` |
| `steps` | yes | Ordered list; the run starts at the first |
| `checks` | | `{ <id>: <check> }` |
| `hold` | | Default for the run's `hold`. See [Holding between steps](running-flows.md#roles). |
| `comparison` | | See [Comparison flows](#comparison-flows) |
| `collaboration` | | Experimental coordinator/board worker modes; see [Cooperative experiments](api.md#cooperative-experiments) |

**Parameters**

| Field | Meaning |
| --- | --- |
| `type` | `text`, `number`, `boolean` or `select` |
| `label` | Form label |
| `default` | Value when empty |
| `required` | Refuse a run without a value |
| `options` | For `select`: strings, or `{ value, label }`. Run creation refuses other values. |
| `hint`, `placeholder` | Form hints |
| `multiline` | Use a text area for `text` |
| `min`, `max` | Input bounds for `number` in the form |

A number parameter must be a non-negative number.

## Steps

| Field | Meaning |
| --- | --- |
| `id` | Unique within the flow |
| `role` | A role, `$speaker` (the role that just spoke) or `$partner` (the other role) |
| `label` | Display name |
| `prompt` | The instruction, as a [template](#templates) |
| `next` | The next step when there is no `route`, or as its last fallback |
| `route` | See [Routing](#routing) |
| `checks` | Check ids to run after the answer |
| `terminal` | The run ends here |
| `outcome` | On a terminal step: `approved`, `done`, `failed`, `changes-requested` or `stopped`; default `done`. The last three are not successful ends, so open check failures do not hold them. |
| `maxVisits` | Visit limit, a number or a template |
| `onExhausted` | The step to go to at the limit |
| `progress` | Step ids `maxVisits` does not block, such as forward progress or a format repair |
| `budgetOf` | On a repair step: the step whose round budget it spends |
| `listen` | Roles whose turn ends answer this step; default is the step's own role |
| `passive` | Queue the prompt instead of waking the session. A held Stop hook still delivers it. |
| `skipPromptIfEmpty` | Send no prompt when this template path is empty |
| `gate` | See [Gates and evidence](#gates-and-evidence) |
| `evidence` | See [Gates and evidence](#gates-and-evidence) |
| `parallel`, `userChoice` | Comparison flows only |

Every step needs a `next`, a route target or `terminal`. A terminal step with a `prompt` delivers it as a final message.

## Routing

On a turn-final message, the first rule that gives a target wins:

| Order | Rule | Shape | Notes |
| --- | --- | --- | --- |
| 1 | `bySpeaker` | `{ <role>: <step> }` | By who spoke |
| 2 | `field` | `{ path, map: { <value>: <step> } }` | A field of this turn's validated artifact, such as `verdict` |
| 3 | `verdict` | `[{ pattern, to, flags? }]` | First match on the first 400 characters, case-insensitive by default |
| 4 | `checks` | `{ any_fail, all_pass }` | Only when at least one check ran |
| 5 | `llm` | `{ question, options: { <step>: <meaning> } }` | The hub's model picks; skipped with the LLM off |
| 6 | `default` | `<step>` | |
| 7 | `next` | `<step>` | The step's own `next` |

- When a schema check failed, `verdict` and `llm` are skipped: the format has to be repaired first.
- If the target is not terminal and `maxVisits` is reached, the run goes to `onExhausted` instead, unless the target is in `progress`.
- A repair step with `budgetOf` spends that step's budget, so a corrected rejection cannot start a cycle the original step could not.
- A route with no target ends the run as `done`.
- A turn end that arrives while a step's prompt is still being handed over is routed as that step's answer once the hand-over finishes, unless the run moved on.
- A turn end while another turn's checks are running is not routed.

Set `route.checksFirst: true` to evaluate the check route before speaker, artifact-field or text-verdict routes. Cooperative final verification uses this so a failing shell check goes to repair even when the verification artifact says approve. Omit it to keep the precedence above.

## Checks

| Type | Fields | Result |
| --- | --- | --- |
| `shell` | `command`, `cwd`, `skipIfEmpty`, `required`, `timeoutSec` (default 300) | Exit code 0 |
| `regex` | `pattern`, `flags` | Matches the turn-final message |
| `llm` | `prompt` | The hub's model answers; skipped with the LLM off |
| `git-clean` | `cwd` | `git status --porcelain` is empty |
| `schema` | `schema`, `strict` | Final JSON block is valid. With `strict: false`, a message with no block is a skip, not a failure. |

Every check also takes a `label`. `command`, `cwd` and `prompt` are templates. Without `cwd`, a command runs in the session's folder. Shell checks run with `CI=1` and without `AGENTHUB_TOKEN`. An empty command is a skip unless `required: true`, which records a failure; `skipIfEmpty` only changes the skip note.

## Templates

| Syntax | Meaning |
| --- | --- |
| `{{a.b}}` | A value |
| `{{a\|b}}` | The first non-empty value |
| `{{#if a.b}}…{{/if}}` | Conditional text. Conditionals do not nest. |

**Context**

| Name | Value |
| --- | --- |
| `params.<name>` | Run parameters |
| `roles.<role>.{agent,name,cwd,project,branch,repoRoot,status,testCommand}` | A role's session |
| `auto.testCommand` | Detected test command |
| `message` | The turn-final message that led here, or the completion summary |
| `checks` | Formatted check results |
| `run.{id,round,fromRound,exchanges,step}` | Run counters |
| `step.{id,label}` | This step |
| `flow.{id,name}` | This flow |
| `execution.id` | The open step execution |
| `snapshot.{id,state,summary}` | The review snapshot of a step with `evidence` |
| `artifacts.{plan,design,review}` | Latest artifacts, rendered. In an MCP run, compact references. |
| `artifacts.{planId,designId,reviewId}` | Their revision ids |
| `artifact`, `artifactId` | This turn's artifact and its id |
| `blueprint.{plan,review,design}` | Format guides from `flows/blueprints`; the `*.mcp.md` variant in an MCP run |
| `mcp` | `mcp` in an MCP run, else empty |
| `comparison.{brief,results,round}` | Comparison flows only: the brief, the current round's results, the round number |

`{{artifacts.review}}` is the review that caused this transition. It is empty after a plain-text review, so `{{artifacts.review|message}}` falls back to the text.

## Artifacts

A `schema` check takes the final fenced `json` block of the message. An untagged block counts; a block tagged with another language does not. A whole message of bare JSON counts too. The final block decides: if it does not parse or is not closed, the check fails, and an earlier block is never used.

| Schema | Kind | Required fields | Extra rules |
| --- | --- | --- | --- |
| `plan.v1` | Plan | `schema`, `title`, `goal`, `steps`, `verification` | Step ids unique; `dependsOn` names real steps |
| `review.v1` | Review | `schema`, `verdict`, `summary`, `items` | `changes_requested` and `blocked` need items; `approve` cannot carry a blocker; item ids unique |
| `design.v1` | Design | `schema`, `title`, `problem`, `options`, `decision`, `components`, `risks`, `acceptance` | The decision must name an option |

- Schemas: [`collaboration-plan.v1`](../flows/schemas/collaboration-plan.v1.json) (experimental cooperative ownership plan), [`plan.v1`](../flows/schemas/plan.v1.json), [`review.v1`](../flows/schemas/review.v1.json), [`design.v1`](../flows/schemas/design.v1.json).
- Format guides: [`flows/blueprints`](../flows/blueprints). Put `{{blueprint.review}}` in a prompt so the role knows the format.
- Review verdicts are `approve`, `changes_requested` and `blocked`. Route on them with `route.field`.
- A flow naming an unknown schema fails validation.

**A format-repair loop.** The built-in flows send a malformed block back to the same role:

```json
{
  "id": "review-format",
  "role": "reviewer",
  "label": "Fix review format",
  "prompt": "Your review block has problems:\n\n{{checks}}\n\nResend it.",
  "checks": ["review-schema"],
  "route": {
    "field": { "path": "verdict", "map": { "approve": "finish", "changes_requested": "fix" } },
    "checks": { "any_fail": "review-format" },
    "default": "fix"
  },
  "maxVisits": 3,
  "onExhausted": "exhausted",
  "progress": ["fix"],
  "budgetOf": "review"
}
```

## Gates and evidence

**`gate`** pauses after a valid structured review.

| Form | When it pauses |
| --- | --- |
| `true` | Always |
| `{ "param": "humanReview" }` | When the parameter is `true`, `on`, `all`, `yes` or `findings` |
| `{ "param": "humanReview", "values": ["findings", "all"] }` | When the parameter is one of the values |

A value ending in `findings` pauses only for a non-approval or a non-empty item list. A plain-text answer has no review gate.

**`evidence`** snapshots a role's workspace when the step is entered, before its role is prompted. It is compared with the workspace when the review completes.

```json
{ "evidence": { "role": "implementer", "exclude": ["**/*.generated"] } }
```

Name the snapshot in the prompt with `{{snapshot.id}}` and `{{snapshot.summary}}`.

## Comparison flows

A flow with `comparison` runs independent workers as child runs.

```json
{ "comparison": { "mode": "research" } }
```

- `mode` is `research`, `implementation` or `discussion`.
- It needs a `coordinator` role and steps named `brief`, `workers` and `done`; `research` and `implementation` also need `compare` and `choice`.
- The `workers` step has `parallel: true`; its `next` is the step that gets the results once every child run has ended. The `choice` step has `userChoice: true`. `userChoice` is comparison-only; `parallel` is also used by the cooperative experiments.
- A run starts with `workers: [{ label?, instructions? }]`, which expand into roles `worker1`, `worker2` and so on.
- Routing back to `workers` starts a new round: every worker gets a child run again. In a `discussion` its prompt carries the coordinator's last message and the results of the round before. Bound the loop with `maxVisits` on the step that routes back; `{{comparison.round}}` is the round number.

See [`flows/parallel-research.json`](../flows/parallel-research.json) and [`flows/brainstorm.json`](../flows/brainstorm.json).
