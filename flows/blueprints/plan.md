Format (strict): end your final message with exactly one fenced ```json block that follows the **plan.v1** schema. Prose before the block is welcome; nothing after it.

Fields:
- `schema`: "plan.v1"
- `title`, `goal`: what is achieved and why (goal ≥ 10 characters)
- `assumptions`: what you take as given
- `steps` (ordered, ≥ 1): each `{ "id", "title", "files": [{ "path", "change" }], "details", "verify", "dependsOn": [ids] }` — `id` short and unique (s1, s2 …); every step names its files (existing paths, or paths to create); `verify` is a concrete command or observation for that step
- `verification`: how the whole result is checked (commands, manual checks)
- `risks`: `[{ "risk", "mitigation" }]`
- `openQuestions`: what only a human can decide (empty array when none)

Example:
```json
{ "schema": "plan.v1", "title": "Rate-limit the hook endpoint", "goal": "Stop a runaway agent from flooding the hub with hook posts.",
  "assumptions": ["Hooks keep posting one event per tool use"],
  "steps": [
    { "id": "s1", "title": "Token bucket per session", "files": [{ "path": "server/hub.mjs", "change": "add a per-session bucket checked in handleHook" }], "details": "60 events per 10 s, excess answered 429", "verify": "node --test test/hub.test.mjs", "dependsOn": [] },
    { "id": "s2", "title": "Hook client backs off on 429", "files": [{ "path": "hooks/hook-client.mjs", "change": "sleep 200 ms and retry once" }], "details": "never fail the agent", "verify": "node --test test/scripts.test.mjs", "dependsOn": ["s1"] }
  ],
  "verification": ["npm test", "burst test: 300 PostToolUse events stay under the limit"],
  "risks": [{ "risk": "legitimate bursts (subagents) hit the limit", "mitigation": "limit per session, generous bucket" }],
  "openQuestions": [] }
```