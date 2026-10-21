# agent-hub HTTP API (v2 contract)

Base URL `http://127.0.0.1:4777`. All responses are JSON unless noted. If the hub was started with
`AGENTHUB_TOKEN`, every `/api`, `/hook`, `/mailbox` and `/events` request must carry
`Authorization: Bearer <token>` or `?token=<token>`.

## Live updates

`GET /events` — Server-Sent Events. Event types (the `data` is JSON):

| event | data | when |
| --- | --- | --- |
| `session` | SessionSummary | any change of a session (status, name, summary…) |
| `message` | `{ sessionId, message: Message }` | a message was recorded for a session |
| `run` | Run | a flow run changed (step, status, checks) |
| `repo` | Repo | repo/worktree info refreshed |
| `digest` | Digest | the cross-session LLM digest was refreshed |
| `alert` | Alert | a new attention item (needs-human, failed check, stuck session) |
| `log` | `{ ts, text }` | hub log line |
| `state` | `{ reason }` | something coarse changed; refetch `/api/state` |

The UI should refetch `/api/state` (debounced) on `session`/`run`/`repo`/`state`, append `message` to the open conversation, and render `digest`/`alert` directly.

## Objects

### SessionSummary
```json
{
  "id": "claude:540fdf71-…",          "agent": "claude" | "codex",
  "sessionId": "540fdf71-…",           "name": "Live app editing" | null,
  "status": "working" | "idle" | "waiting" | "ended",   // "waiting": held Stop hook, or idle while its run expects the partner (see waitingFor)
  "statusAt": 1792617000000,           "attention": { "type": "permission_prompt", "message": "…", "ts": … } | null,
  "cwd": "/Users/me/git/app",          "project": "app", "repoRoot": "/Users/me/git/app", "branch": "feat/x",
  "worktree": { "path": "/Users/me/git/app/.claude/worktrees/foo", "isMain": false } | null,
  "model": "gpt-6.1-sol", "permissionMode": "default", "entrypoint": "claude-desktop" | null, "pid": 3019,
  "startedAt": …, "endedAt": null, "lastEventAt": …, "lastEvent": "Stop",
  "turns": 12, "toolCalls": 80, "messageCount": 95, "pendingCount": 0,
  "held": false, "mailbox": true, "muted": false, "waitingFor": "codex:…" | null,
  "lastMessage": { "kind": "assistant", "ts": …, "preview": "first 140 chars" } | null,
  "summary": { "ts": …, "headline": "Wiring the hub UI", "summary": "…≤80 words…", "state": "implementing", "needsHuman": false, "openQuestions": [] } | null,
  "run": { "id": "r1", "flowId": "implement-review", "role": "reviewer", "step": "review" } | null,
  "transcriptPath": "/Users/me/.claude/projects/…/x.jsonl"
}
```

### Message (per session, newest last)
```json
{ "id": 123, "ts": …, "kind": "user" | "assistant" | "tool" | "event" | "partner" | "hub",
  "text": "…", "meta": { "tool": "Bash", "runId": "r1", "type": "review-request", "from": "codex:…" },
  "direction": "in" | undefined, "transport": "stop-hook" | "mailbox" | "codex-queue" | "outbox-at-stop" | "outbox-next-prompt" | "superseded", "deliveredAt": …,
  "eval": { "gist": "ran tests, 2 failing", "state": "testing", "needsHuman": false, "concern": null } | undefined }
```
`user` = prompt typed by the human (or injected context), `assistant` = turn-final message, `tool` = one tool call (name: summary), `event` = lifecycle (session start/end, notification), `partner` = a message that the hub delivered from another session, `hub` = a message the hub/UI delivered.

### Transcript entry (`/api/sessions/:id/transcript`, read from disk, both tools)
```json
{ "ts": "2026-10-21T21:01:15.000Z", "role": "user" | "assistant" | "tool" | "system", "kind": "text" | "tool_use" | "tool_result" | "thinking" | "event" | "meta", "tool": "Bash", "text": "…", "isError": false }
```

### Repo
```json
{ "root": "/Users/me/git/app", "name": "app", "defaultBranch": "main",
  "worktrees": [ { "path": "/Users/me/git/app", "branch": "main", "head": "abc123", "isMain": true, "dirty": 3, "ahead": 1, "behind": 0, "sessions": ["claude:…"] } ],
  "pr": { "number": 42, "title": "…", "url": "…", "state": "OPEN", "reviewDecision": "CHANGES_REQUESTED", "branch": "feat/x" } | null,
  "recentCommits": [ { "hash": "abc123", "subject": "…", "when": "2 hours ago", "author": "…" } ],
  "testCommand": "npm test" | null,      // auto-detected; flows use it when their testCommand param is empty
  "refreshedAt": … }
```

### Flow (runbook definition) and Run
```json
{ "id": "implement-review", "name": "Implement → review loop", "description": "…", "builtin": true,
  "roles": { "implementer": { "label": "Implementer", "hint": "the session that writes code" }, "reviewer": { "label": "Reviewer", "hint": "prefer the other tool" } },
  "params": { "task": { "type": "text", "label": "Task", "required": false }, "testCommand": { "type": "text", "label": "Test command (shell check)", "default": "" }, "maxRounds": { "type": "number", "default": 5 }, "postToGithub": { "type": "boolean", "default": false } },
  "steps": [ { "id": "implement", "role": "implementer", "label": "Implement", "prompt": "…{{params.task}}…", "next": "review" },
             { "id": "review", "role": "reviewer", "label": "Review", "checks": ["tests"],
               "route": { "verdict": [ { "pattern": "^\\s*APPROVED", "to": "finish" }, { "pattern": "CHANGES REQUESTED", "to": "fix" } ],
                          "checks": { "any_fail": "fix", "all_pass": "finish" },
                          "llm": { "question": "Did the reviewer approve?", "options": { "finish": "approved", "fix": "changes requested" } },
                          "bySpeaker": { "a": "b-turn" },
                          "default": "fix" },
               "maxVisits": "{{params.maxRounds}}", "onExhausted": "exhausted" },
             { "id": "fix", "role": "implementer", "label": "Fix", "next": "review" },
             { "id": "finish", "role": "implementer", "label": "Finish", "terminal": true },
             { "id": "exhausted", "role": "implementer", "label": "Needs a human", "terminal": true, "outcome": "failed" } ],
  "checks": { "tests": { "type": "shell", "label": "Tests pass", "command": "{{params.testCommand|auto.testCommand}}", "cwd": "{{roles.implementer.cwd}}", "skipIfEmpty": true, "timeoutSec": 600 },
              "verdict-present": { "type": "regex", "label": "Starts with a verdict", "pattern": "^(APPROVED|CHANGES REQUESTED)", "flags": "i" },
              "actionable": { "type": "llm", "label": "Review is actionable", "prompt": "…{{message}}…" },
              "clean": { "type": "git-clean", "label": "Tree is committed", "cwd": "{{roles.implementer.cwd}}" } },
  "hold": true }
```
Route evaluation order on a turn-final message: `bySpeaker` (role of the speaker → step) → `verdict` (first matching regex, tested on the first 400 chars, case-insensitive by default) → `checks` (`any_fail` / `all_pass`, only when at least one check ran) → `llm` (the hub's model picks one of `options`) → `default` → `next`. If the chosen step is not terminal and the current step's `maxVisits` is reached, the run goes to `onExhausted` instead. A step's `role` may be `$partner` or `$speaker` (resolved against the session that triggered the transition); `listen: [roles…]` makes a step react to any of those roles' turn ends. Templates: `{{a.b}}`, `{{a|b}}` (first non-empty), `{{#if a.b}}…{{/if}}`; context: `params`, `roles.<role>.{agent,name,cwd,project,branch,testCommand}`, `auto.testCommand`, `message`, `checks` (formatted results), `run.{id,round,fromRound,exchanges}`, `step.{id,label}`, `flow.{id,name}`.
```json
{ "id": "r1", "flowId": "implement-review", "flow": Flow, "status": "running" | "done" | "failed" | "stopped",
  "bindings": { "implementer": "claude:…", "reviewer": "codex:…" }, "params": { "task": "…", "maxRounds": 5 },
  "step": "review", "expecting": { "stepId": "review", "sessionId": "codex:…" }, "visits": { "review": 2, "fix": 1 },
  "createdAt": …, "endedAt": null, "outcome": null | "approved" | "failed" | "stopped",
  "history": [ { "ts": …, "step": "implement", "role": "implementer", "sessionId": "claude:…", "event": "started" | "message" | "checks" | "routed" | "delivered",
                 "message": "turn-final text", "checks": [ { "id": "tests", "label": "Tests pass", "pass": true, "detail": "…", "ms": 1200, "skipped": false } ],
                 "route": { "to": "fix", "by": "verdict" | "checks" | "llm" | "default" | "exhausted", "reason": "…" }, "transport": "stop-hook" } ] }
```

### Digest and Alert
```json
{ "ts": …, "text": "markdown, ≤150 words: what every live session is doing, what needs a human", "model": "openai-codex/gpt-5.4-mini" }
{ "id": "a1", "ts": …, "level": "info" | "warn", "sessionId": "claude:…" | null, "runId": "r1" | null, "title": "Reviewer needs a human", "detail": "…", "acked": false }
```

## Endpoints

### State
* `GET /api/state` → `{ hub: { version, startedAt, home, holds: [], mailboxes: [], llm: { enabled, model, reason, calls, errors, cost } }, sessions: SessionSummary[], runs: Run[] (newest first, no flow snapshot), flows: Flow[] (definitions), repos: Repo[], digest: Digest|null, alerts: Alert[] (unacked first) }`
* `GET /api/log` → `[{ ts, text }]` last 300 hub log lines
* `GET /healthz` → `{ ok, version }` (no auth)

### Sessions and conversations
* `GET /api/sessions/:id` → SessionSummary (its `run` is the short `{id, flowId, role, step, status}` summary) + `messages: Message[]` + `outbox: [...]` + `runDetail: Run|null` (the full run with history, when the session is in a running flow)
* `GET /api/sessions/:id/transcript?limit=300` → `{ entries: TranscriptEntry[], total, file }` or `{ entries: [], error }`
* `POST /api/sessions/:id/send` `{ text, kind?: "hub" }` → `{ ok, transport }` — deliver an instruction to this session (held Stop hook → mailbox → codex queue → next prompt)
* `POST /api/sessions/:id/release` → release a held Stop hook (session goes idle)
* `POST /api/sessions/:id/mute` `{ muted: boolean }` → `{ ok, muted, flushed }` — muted: turn-final messages are not relayed into flows and deliveries wait in the outbox (transport `muted`); unmuting flushes through the mailbox or Codex queue when the session is idle (`flushed` names the transport or is null)
* `POST /api/sessions/:id/name` `{ name }` → rename in the hub
* `POST /api/sessions/:id/summarize` → force an LLM summary refresh → `{ summary }`
* `DELETE /api/sessions/:id` → forget

### Flows and runs
* `GET /api/flows` → Flow[]; `GET /api/flows/:id` → Flow
* `PUT /api/flows/:id` body Flow → save a user flow (stored in `~/.agenthub/flows/<id>.json`); `DELETE /api/flows/:id` (user flows only)
* `POST /api/runs` `{ flowId, bindings: { role: sessionId }, params: {…}, hold?: boolean }` → Run (starts immediately: first step's prompt is delivered). `hold` defaults to the flow's `hold` (false for all built-ins): with hold, a session's Stop hook is kept open while the partner works; without, it goes idle and the partner's answer arrives by mailbox / Codex queue / next prompt
* `GET /api/runs` → Run[] (history included, flow snapshot omitted); `GET /api/runs/:id` → Run with `flow` (the definition snapshot taken when the run started)
* `POST /api/runs/:id/stop` → stop (releases holds); `POST /api/runs/:id/advance` `{ stepId }` → force-route to a step now; `POST /api/runs/:id/swap` `{ a: role, b: role }` → swap two role bindings; `POST /api/runs/:id/retry-checks` → re-run the current step's checks
* `POST /api/runs/:id/message` `{ role, text }` → send an ad-hoc message to a role's session inside the run context

### Repos and worktrees
* `GET /api/repos` → Repo[] (derived from sessions' repo roots + `~/.agenthub/repos.json` extras)
* `POST /api/repos` `{ root }` → add a repo to watch; `DELETE /api/repos?root=…`
* `POST /api/repos/refresh` `{ root? }` → refresh now
* `POST /api/repos/worktrees` `{ root, branch, base?: "main", path? }` → create a worktree (`git worktree add`) → `{ path, branch }`
* `DELETE /api/repos/worktrees` `{ path, force? }` → remove a worktree
* `POST /api/spawn` `{ agent: "claude"|"codex", cwd, prompt, model?, background?: boolean, worktree?: { root, branch, base? } }` → `{ pid, logFile, command, cwd, hooksInline }` — start a new headless session, optionally in a fresh worktree. The hub passes its hooks inline (`codex exec -c hooks.<Event>=…`, `claude -p --settings {hooks}`), so spawned sessions report to the hub even without a global hook install.

### LLM
* `GET /api/llm` → llm status
* `POST /api/llm/ask` `{ question }` → `{ answer }` — answers about current sessions/runs (hub builds the context from summaries, digest, run states)
* `POST /api/digest/refresh` → Digest
* `POST /api/alerts/:id/ack` → ok; `POST /api/alerts/ack-all`; `DELETE /api/alerts` (clear all)

### Hooks (used by the agents, not the UI)
* `POST /hook/claude`, `POST /hook/codex` — hook JSON in, hook decision out
* `GET /mailbox/:id?wait=ms` — long-poll used by the Claude mailbox hook
