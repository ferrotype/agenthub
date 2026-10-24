Format (strict): end your final message with exactly one fenced ```json block that follows the **design.v1** schema. Prose before the block is welcome; nothing after it.

Fields:
- `schema`: "design.v1"
- `title`, `problem` (what must be solved and for whom), `context` (what exists today), `constraints`
- `options` (≥ 1): `[{ "name", "summary", "pros": [], "cons": [] }]` — the alternatives you weighed
- `decision`: `{ "option": <one of the option names>, "rationale" }`
- `components` (≥ 1): `[{ "name", "responsibility", "interfaces": [], "files": [] }]` — what the solution is made of
- `dataFlow`: ordered statements of what moves where
- `risks`: `[{ "risk", "mitigation" }]`; `openQuestions`: for a human; `acceptance` (≥ 1): how we will know it works

Example:
```json
{ "schema": "design.v1", "title": "Human gate for reviews", "problem": "Reviews pass to the implementer automatically; the owner wants to amend or drop items first.",
  "context": "Runs route on the review verdict with no pause state.", "constraints": ["no new dependencies", "runs must survive a hub restart while paused"],
  "options": [ { "name": "pause state on the run", "summary": "a paused status with the editable items stored on the run", "pros": ["simple", "survives restarts"], "cons": ["one more status to handle in the UI"] },
               { "name": "gate role", "summary": "a pseudo-session the human answers through", "pros": ["reuses delivery"], "cons": ["awkward editing", "fake session"] } ],
  "decision": { "option": "pause state on the run", "rationale": "Smallest change; the items are already on the run." },
  "components": [ { "name": "gate state", "responsibility": "hold the editable review and the human's decision", "interfaces": ["POST /api/runs/:id/gate"], "files": ["server/flows.mjs"] } ],
  "dataFlow": ["review arrives", "run pauses with a copy of the items", "human edits and resumes", "edited review is routed as if the reviewer had sent it"],
  "risks": [{ "risk": "a paused run looks stalled", "mitigation": "its own status and alert" }],
  "openQuestions": ["should the human be able to approve outright?"],
  "acceptance": ["a paused run resumes with the edited items in the implementer's prompt"] }
```