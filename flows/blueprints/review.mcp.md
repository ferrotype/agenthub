Format (strict): publish the review as an artifact, do not paste it in your message. Call `agenthub_artifact_publish` with your session handle, `schema: "review.v1"` and the review as `content`; it returns the artifact id. Then call `agenthub_step_complete` with that artifact id and a one-line summary (the verdict and the number of items). End your turn with a short note of what you published. A message without a published artifact fails the format check.

Fields of the review (review.v1):
- `schema`: "review.v1"
- `subject`: "plan", "code" or "design" — what you reviewed
- `verdict`: "approve" (nothing blocking; minor items may remain), "changes_requested" (the author must act on the items) or "blocked" (cannot proceed without a human decision)
- `summary`: two or three sentences
- `items`: one entry per finding, each `{ "id", "severity", "kind", "file", "lines", "step", "title", "detail", "suggestion" }`
  - `severity`: "blocker" | "major" | "minor" | "nit"; `kind`: "bug" | "missing-test" | "design" | "security" | "performance" | "correctness" | "clarity" | "scope" | "question" | "other"
  - for code: `file` is relative to the implementer's workspace directory named in the review prompt, even when that directory is a repository subdirectory; `lines` is [start] or [start, end]. Do not use absolute paths or `..`; a finding without a source location has `file`/`lines` null.
  - for a plan or design: `step` is the plan step id or section, and `file`/`lines` are null
  - `detail`: what is wrong and why it matters; `suggestion`: the concrete change you want (or null)
- `notes`: anything that is not a finding (or null)

Rules: "changes_requested" and "blocked" need at least one item; "approve" must not carry a blocker; ids unique (r1, r2 …). Itemise — never bundle several findings into one item. If the publish returns validation problems, fix exactly those fields and publish again.

To read what you review when an instruction names an artifact id: `agenthub_artifact_get` returns it whole when it fits; `agenthub_artifact_list_findings` / `agenthub_artifact_get_finding` page a plan's steps or a review's items by stable id.
