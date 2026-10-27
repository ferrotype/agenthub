Format (strict): publish the design as an artifact, do not paste it in your message. Call `agenthub_artifact_publish` with your session handle, `schema: "design.v1"` and the design as `content`; it returns the artifact id. Then call `agenthub_step_complete` with that artifact id and a one-line summary. End your turn with a short note of what you published. A message without a published artifact fails the format check.

Fields of the design (design.v1):
- `schema`: "design.v1"
- `title`, `problem` (what must be solved and for whom), `context` (what exists today)
- `constraints`: what the design must respect
- `options` (≥ 1): each `{ "name", "summary", "pros": [], "cons": [] }` — the alternatives you weighed
- `decision`: `{ "option": <one of the option names>, "rationale" }`
- `components` (≥ 1): each `{ "name", "responsibility", "interfaces": [], "files": [] }`
- `dataFlow`: ordered statements of how data moves
- `risks`: `[{ "risk", "mitigation" }]`; `openQuestions`: what only a human can decide; `acceptance` (≥ 1): how the result is judged

If the publish returns validation problems, fix exactly those fields and publish again (a new revision; name the earlier one as `parentId`).
