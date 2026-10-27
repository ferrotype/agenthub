Format (strict): publish the plan as an artifact, do not paste it in your message. Call `agenthub_artifact_publish` with your session handle, `schema: "plan.v1"` and the plan as `content`; it returns the artifact id. Then call `agenthub_step_complete` with that artifact id and a one-line summary. End your turn with a short note of what you published. A message without a published artifact fails the format check.

Fields of the plan (plan.v1):
- `schema`: "plan.v1"
- `title`, `goal`: what is achieved and why (goal ≥ 10 characters)
- `assumptions`: what you take as given
- `steps` (ordered, ≥ 1): each `{ "id", "title", "files": [{ "path", "change" }], "details", "verify", "dependsOn": [ids] }` — `id` short and unique (s1, s2 …); every step names its files (existing paths, or paths to create); `verify` is a concrete command or observation for that step
- `verification`: how the whole result is checked (commands, manual checks)
- `risks`: `[{ "risk", "mitigation" }]`
- `openQuestions`: what only a human can decide (empty array when none)

If `agenthub_artifact_publish` returns validation problems, fix exactly those fields and publish again (a new revision; name the earlier one as `parentId`). A plan over 2 MiB is refused whole: shorten it.
