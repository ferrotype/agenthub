Format (strict): end your final message with exactly one fenced ```json block that follows the **review.v1** schema. Prose before the block is welcome; nothing after it.

Fields:
- `schema`: "review.v1"
- `subject`: "plan", "code" or "design" — what you reviewed
- `verdict`: "approve" (nothing blocking; minor items may remain), "changes_requested" (the author must act on the items) or "blocked" (cannot proceed without a human decision)
- `summary`: two or three sentences
- `items`: one entry per finding, each `{ "id", "severity", "kind", "file", "lines", "step", "title", "detail", "suggestion" }`
  - `severity`: "blocker" | "major" | "minor" | "nit"; `kind`: "bug" | "missing-test" | "design" | "security" | "performance" | "correctness" | "clarity" | "scope" | "question" | "other"
  - for code: `file` (repo-relative path) and `lines` ([start] or [start, end]); for a plan or design: `step` (the plan step id, or the section) and `file`/`lines` null
  - `detail`: what is wrong and why it matters; `suggestion`: the concrete change you want (or null)
- `notes`: anything that is not a finding (or null)

Rules: "changes_requested" and "blocked" need at least one item; "approve" must not carry a blocker; ids unique (r1, r2 …). Itemise — never bundle several findings into one item.

Example:
```json
{ "schema": "review.v1", "subject": "code", "verdict": "changes_requested",
  "summary": "The limiter works but one path bypasses it and the test does not cover bursts.",
  "items": [
    { "id": "r1", "severity": "major", "kind": "bug", "file": "server/hub.mjs", "lines": [412, 418], "step": null, "title": "Mailbox posts skip the bucket", "detail": "handleMailbox calls addMessage directly, so a runaway poller is not limited.", "suggestion": "Route it through handleHook's bucket check." },
    { "id": "r2", "severity": "minor", "kind": "missing-test", "file": "test/hub.test.mjs", "lines": null, "step": null, "title": "No burst test", "detail": "Nothing exercises the 429 path.", "suggestion": "Post 100 events in a loop and assert the last ones get 429." }
  ],
  "notes": null }
```