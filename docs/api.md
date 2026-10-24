# agent-hub HTTP API (v2 contract)

Base URL `http://127.0.0.1:4777`. All responses are JSON unless noted. If the hub was started with
`AGENTHUB_TOKEN`, every `/api`, `/hook`, `/mailbox` and `/events` request must carry
`Authorization: Bearer <token>` or `?token=<token>`.

## Storage

State lives in `<AGENTHUB_HOME>/state.db` (SQLite through `node:sqlite`, WAL journal, `synchronous=NORMAL`; schema version in `PRAGMA user_version`, numbered migrations in `server/db.mjs`, currently 3). Tables: `sessions` (one JSON row per session, `forgotten_at` on forget), `runs` (status, data, and a `flow_snapshot` that a trigger makes immutable; `deleted_at` on delete), `run_sessions` (which session held which role when, including swaps and launches), `messages` (append-only archive, full text, `run_id`/`run_role`), `transcript_entries` + `transcript_cursors` (run transcript cache), `message_summaries` (hub summaries keyed by a typed source reference `(source, ref_id)`; `source = 'message'` → `messages.id`; the original rows are never changed), `alerts`, `meta` (repos, digest, message sequence, import record). Session/run/alert changes are written in one transaction per debounced flush (250 ms) and on shutdown; the flush only marks a row as written after its transaction commits, so a failed flush is retried in full. A run row and its bindings are written before `POST /api/runs` answers. Archive rows are written immediately; if a write fails, the row (and every later one) waits in an uncapped in-memory queue that is retried in order every 2 s. While it is non-empty, `GET /api/state` → `hub.archivePending` counts it and a warn alert "Message archive writes are failing" is raised; queued rows are lost only if the hub stops before writes work again (the log then says how many). Flow definitions are not in the database: built-ins in `flows/*.json`, user flows in `<AGENTHUB_HOME>/flows/<id>.json`.

Upgrading from a JSON-state hub: on the first start the hub imports `state.json` in one transaction, records its SHA-256, and renames it to `state.json.imported-<time>.bak` (byte-identical backup). The same file is never imported twice (a crash before the rename is safe). A `state.json` that is not valid JSON, not agenthub state, or that differs from the imported one is left in place untouched and reported in the log and as a warn alert; malformed entries inside an otherwise valid file are skipped, counted in the alert, and remain in the backup. Fix or replace a rejected file and restart: it is imported then, even if the hub has run meanwhile. Message ids the hub has used meanwhile are not overwritten: a legacy message whose id is taken is renumbered above every id in use (its old id is kept in `meta.importedId`, the outbox follows it), a session the hub already knows keeps its current row and gains the old messages, and a run whose id is taken by a different run is not imported (reported, kept in the backup). The import note in the log/alert counts each case. A database with a newer schema version than the hub understands is refused at startup.

## Live updates

`GET /events` — Server-Sent Events. Event types (the `data` is JSON):

| event | data | when |
| --- | --- | --- |
| `session` | SessionSummary | any change of a session (status, name, summary…) |
| `message` | `{ sessionId, message: Message, update?: true }` | a message was recorded for a session; `update: true` (or an id the client already holds) re-sends an existing message with new fields (turn evaluation): merge it, never count it as new |
| `summary` | `{ source: "message", id, runId, sessionId, summary: HubSummary }` | a hub summary of an archived message changed (`pending` → `done` / `error`) |
| `run` | Run | a flow run changed (step, status, checks) |
| `repo` | Repo | repo/worktree info refreshed |
| `digest` | Digest | the cross-session LLM digest was refreshed |
| `alert` | Alert | a new attention item (needs-human, failed check, stuck session) |
| `log` | `{ ts, text }` | hub log line |
| `archive` | `{ runId, sessionId, added }` | new transcript entries were cached for a run (refetch its `/transcript` page) |
| `state` | `{ reason }` | something coarse changed; refetch `/api/state` |

The UI should refetch `/api/state` (debounced) on `session`/`run`/`repo`/`state`, append a new `message` to the open conversation (and merge an `update` into every cache that holds it, without unread/count changes), patch `summary` into the run archive it belongs to, and render `digest`/`alert` directly. After a reconnect, `GET /api/runs/:id/summaries?since=` catches up on summaries of older messages (forward paging by id cannot deliver those).

The web UI keeps one `/events` connection per browser and token, not per tab: tabs attach to a same-origin
SharedWorker (`ui/lib/live-worker.js`, named after a SHA-256 of the token, never the token itself) that fans the
stream out and resyncs tabs after a reconnect. Browsers allow ~6 HTTP/1.1 connections per host, so one stream
per tab stalled page loads once several tabs were open. Where SharedWorker, `crypto.subtle` (non-localhost plain
HTTP with a token) or EventSource inside workers is missing, each tab opens its own stream, releases it while
hidden ("Paused") or unloading, and resyncs when shown; several *visible* fallback tabs can still exhaust the pool.
`hub.liveStreams` in `/api/state` counts open `/events` connections.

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
  "model": "gpt-6.1-sol" | null,       // the model the session reports (never the hub's own summarizer model)
  "modelSource": "hook" | "transcript" | null,   // hook input.model, or the newest model named in its transcript (Claude message.model, Codex turn_context.model), read incrementally from where the last read stopped (bounded; a replaced or truncated file is read afresh); known sessions are checked at startup and every 5 s (a read only when the transcript changed), so no new turn is needed
  "requestedModel": "sonnet" | null,   // what the hub asked for when it launched/spawned it; null = the CLI's default (or a desktop app's own choice)
  "repoKey": "/Users/me/git/app" | null,   // canonical repository: the main checkout (mainRoot, else repoRoot); worktrees of one repo share it, two repos with the same folder name do not
  "topic": { "label": "Rate limiter middleware", "source": "llm" | "user", "model"?: "…", "ts": … } | null,   // stable grouping topic; null = Uncategorized
  "topicState": { "status": "pending" | "error" | "no-content", "error"?: "…", "ts": … } | null,
  "runs": [ { "runId": "r1", "flowId": "implement-review", "role": "reviewer", "roles": ["reviewer"], "status": "done", "createdAt": …, "boundAt": …, "unboundAt": … | null, "launched": false } ],   // every run it took part in (ended ones too; deleted runs not), from run_sessions, oldest first; a run appears once even after a swap
  "permissionMode": "default", "entrypoint": "claude-desktop" | null, "pid": 3019,
  "startedAt": …, "endedAt": null, "lastEventAt": …, "lastEvent": "Stop",
  "turns": 12, "toolCalls": 80, "messageCount": 95, "pendingCount": 0,
  "held": false, "mailbox": true, "muted": false, "waitingFor": "codex:…" | null,
  "lastMessage": { "kind": "assistant", "ts": …, "preview": "first 140 chars" } | null,
  "summary": { "ts": …, "headline": "Wiring the hub UI", "summary": "…≤80 words…", "state": "implementing", "needsHuman": false, "openQuestions": [] } | null,
  "run": { "id": "r1", "flowId": "implement-review", "role": "reviewer", "step": "review", "status": "running" } | null,
  "launch": { "runId": "r1", "role": "reviewer", "provider": "codex-cli", "ready": true, "readyAt": … } | undefined,   // only on sessions the hub launched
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
`fullChars` is set when the text was clipped to 40,000 characters for the in-memory window; the archive (`/api/messages/:id`) has all of it. `meta.launchReady` marks a launched session's startup turn (it answers the hub's "reply READY" prompt and is never routed).

### Archived message (`/api/sessions/:id/messages`, `/api/runs/:id/messages`, `/api/messages/:id`)
A Message as above with the **full** text, plus `sessionId`, `runId` (the run the session was bound to, or the run the delivery belonged to), `role` (its role in that run), `chars` (text length), `source` (`hook` = from a hook event, `hub` = delivered by the hub, `import` = imported from a v1 `state.json`). Tool messages carry `meta.input` and `meta.response` (the hook's full `tool_input` and `tool_response` as JSON text). In list pages (`/messages`) each is shortened to 4,000 characters and `meta.inputChars` / `meta.responseChars` give the full length; `GET /api/messages/:id` returns them whole.

Run message pages (`/api/runs/:id/messages`) and `GET /api/messages/:id` add `summary: HubSummary` where one applies:
```json
{ "status": "pending" | "done" | "error" | "unavailable" | "deferred", "text": "1–3 sentences" | undefined, "model": "openai-codex/gpt-5.6-luna" | undefined, "error": "…" | undefined, "attempts": 1, "ts": … }
```
A hub summary is written by the hub's own LLM (the digest model) for a substantive conversational run message: a prompt, reply or hub delivery of at least 280 characters. Short replies (READY, APPROVED…) and step prompts that relay another session's turn (`meta.from` names a session; the original turn has the summary) get none (no `summary` field). New messages are queued as they are archived; older ones when a run page lists them, so history is summarized page by page on demand. Generation never runs in a hook's path, at most two at a time, one job per message, at most 200 waiting (`deferred` = not queued yet; listing again queues it). A stored `done` or `error` is never regenerated by listing; `unavailable` means the LLM is off (nothing is stored). The prompt reads the full archived text (head and tail of very long texts), not the clipped window.

### Task summary (`run.taskSummary` on every Run, and `POST /api/runs/:id/task-summary`)

The run's task is its first task-like parameter with text (`task`, `goal`, `topic`, `feature`, `description`, `prompt`, `spec`, in that order; `ui/lib/task.js`, shared by the hub and the UI); no other parameter is ever a task, however long. Its summary is written by the hub's LLM (the digest's), kept on the run (`runs.data` in `state.db`) keyed to the run, the field and the exact text, and never replaces the original parameter, which is returned unchanged in `params`. Absent when the run has no task or an empty one.

`{ status: "short" | "none" | "pending" | "done" | "error" | "deferred" | "unavailable", field, sourceChars, epoch, rev, text?, model?, error?, attempts?, ts?, regenError?, regenAt? }` — `short`: under 280 characters, shown whole, never summarized; `none`: not summarized yet (archived runs until someone opens them; also after a restart interrupted a job — `pending` is never persisted); `deferred`: only in a reply, the queue (50) is full; `unavailable`: the hub's LLM is off (a stored `done` or `error` is still returned as it is, and `retry` is refused with 409 rather than touching it). Regeneration (`retry: true`): while it runs the state is `pending` (no `text`). If it fails and the run had a `done` summary of the same text, the result stays `done` with the previous `text`, `model` and `ts`, `attempts` counts the failed try, and `regenError` (the error message) and `regenAt` (ms) say it failed; a later successful generation replaces the whole state and drops both fields, a later failed one replaces them. A failure with no earlier summary is `status: "error"` with `error` and `attempts` (no `regenError`). One model call at a time, one job per run; reads (`GET /api/state`, `/api/runs`, `/api/runs/:id`) never start one. A result whose run was deleted, whose task text changed or whose job was replaced is dropped.

Ordering: compare `epoch` first, then `rev`. `epoch` is when the serving hub process started (ms) and is stamped on every state it returns, stored ones included. `rev` only grows within one process (each new pending job or written result takes `max(now in ms, previous rev + 1)`); it is not ordered across restarts: a stored `done` / `error` keeps the `rev` it was written with, and `none` / `unavailable` carry the stored result's `rev` or 0, so a restarted hub's state may have a lower `rev` than one the client saw from the previous process. A client that gets states by SSE `run` events, `GET` replies and `POST` replies keeps the one with the larger `epoch`, and within the same `epoch` the one with the larger (or equal, i.e. the later-arriving) `rev`; so a slow reply never brings back an older state, and a restarted hub's states (even `none`) replace the previous process's.

### Transcript cache entry (`/api/runs/:id/transcript`)
```json
{ "id": 812, "sessionId": "codex:…", "agent": "codex", "runId": "r1", "role": "reviewer",
  "source": "transcript" | "stop-hook", "file": "/Users/me/.codex/sessions/…/rollout-….jsonl", "pos": 48213,
  "ts": 1792617000000, "capturedAt": 1792617001500, "entryRole": "user" | "assistant" | "tool" | "system",
  "kind": "text" | "tool_use" | "tool_result" | "thinking" | "event" | "meta", "tool": "shell", "text": "…", "chars": 1234,
  "isError": false, "matchedEntryId": 811 | undefined }
```
`pos` is the byte offset of the source line. `source: "stop-hook"` entries are the Stop hook's `last_assistant_message`, recorded at once because the CLI often flushes its transcript after the hook fired; once the same text appears in the transcript the entry gets `matchedEntryId` and is hidden unless `includeMatched=1`.

### Run archive: what is complete and what is not
* **Hook messages: complete for what hooks report.** Every message the hub records (prompt, turn-final reply, tool call line, lifecycle event, hub delivery) is written to `state.db` the moment it is recorded, before the 40,000-character UI clip and before the 400-message in-memory window evicts anything. Text is stored in full; tool calls are stored as the one-line summary plus the hook's full tool input and response. The only bound is the hook request limit (64 MiB per hook event; a larger event is rejected with 400 and logged). A failed archive write is queued and retried (see Storage above), not dropped. Messages are kept when the session is forgotten and when the run is deleted (runs are soft-deleted), independent of the CLIs' own logs; nothing is pruned automatically.
* **Transcript cache: best effort, flow-bound sessions only.** While a session is bound to a starting or running run the hub copies its transcript entries (text, thinking, tool calls and tool results, per the readers in `server/transcript.mjs`) into the cache after each Stop (at once and 1.5 s, 5 s, 15 s later), at SessionEnd, and when the run ends (at once, 2 s and 10 s later). Each entry is attributed by its timestamp (capture time when it has none) to the run and role whose binding interval of that session contains it (`run_sessions`: bind, unbind, swap), else to the nearest interval within 2 s; entries written while the session was in no run are not cached. The cursor is per session and file, so a delayed pass of an ended run never files a later run's entries under it. A Stop-hook copy of a final message is hidden (`matchedEntryId`) once a transcript entry of the same session and run with the same text, written during that turn (after the session's previous Stop, at most 5 s after this one), appears; each transcript entry stands in for at most one Stop copy, so an identical reply in a later turn or run stays visible. Entries are stored in full (no per-entry cap; clipping is display-only — the UI shows 50,000 characters and links to `GET /api/runs/:id/transcript/:entryId`). Reading is incremental by byte cursor in 8 MiB passes, each its own transaction with its cursor (up to 64 passes per capture; the rest on the next capture). A single JSONL line longer than a pass is read whole up to 256 MiB; a longer line is not cached — an `event` entry records its offset and size and the cursor moves past it, so nothing stalls; only complete lines are read (a line still being written is read next time); duplicates are skipped by a hash of the line, so a file that is truncated, replaced (new inode) or whose first 4 KiB changed is re-read from the top without duplicating. Lost when: the CLI never writes the entry, the transcript path is unknown or moves to a file the hub was never told about, the hub is down for the whole window after a turn and the run ends, or the entry lands more than ~15 s after the last Stop of a run that then ends (the final 10 s pass is the last read). Codex writes each chat message twice (a `response_item` message and an `event_msg` user/agent message, one after the other); only that pair is collapsed — a text entry equal to the previous text entry from the other record type. Tool calls and results are never collapsed, and identical whole lines are stored once (dedup by line hash). Codex's rollout format is not a stable interface; unknown record types are ignored.
* **Final output:** the Stop hook copy (`source: "stop-hook"`) is always kept for bound sessions, so a reply is in the cache even if the transcript never flushes it.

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
Route evaluation order on a turn-final message: `bySpeaker` (role of the speaker → step) → `field` (a value of this turn's validated artifact, `{ "path": "verdict", "map": { "approve": "finish", "changes_requested": "fix" } }`) → `verdict` (first matching regex, tested on the first 400 chars, case-insensitive by default) → `checks` (`any_fail` / `all_pass`, only when at least one check ran) → `llm` (the hub's model picks one of `options`) → `default` → `next`. If the chosen step is not terminal and the current step's `maxVisits` is reached, the run goes to `onExhausted` instead. A turn end that arrives while the run is entering a step (its prompt is still being handed over, e.g. `codex queue` delivered it but has not exited) is held back and routed as the answer to that step once the hand-over finishes, unless the run moved on meanwhile; a turn end while checks of another turn run is not routed (it cannot be an answer to a prompt not yet sent). A step's `role` may be `$partner` or `$speaker` (resolved against the session that triggered the transition); `listen: [roles…]` makes a step react to any of those roles' turn ends. Templates: `{{a.b}}`, `{{a|b}}` (first non-empty), `{{#if a.b}}…{{/if}}`; context: `params`, `roles.<role>.{agent,name,cwd,project,branch,testCommand}`, `auto.testCommand`, `message`, `checks` (formatted results), `run.{id,round,fromRound,exchanges}`, `step.{id,label}`, `flow.{id,name}`.
```json
{ "id": "r1", "flowId": "implement-review", "flow": Flow, "status": "starting" | "running" | "paused" | "done" | "failed" | "stopped",
  "bindings": { "implementer": "claude:…", "reviewer": "codex:…" }, "params": { "task": "…", "maxRounds": 5 },
  "launch": null | { "reviewer": { "provider": "codex-cli", "agent": "codex", "cwd": "/Users/me/git/app", "model": null, "sandbox": "workspace-write",
                                   "hold": true, "state": "pending" | "launching" | "awaiting-user" | "registered" | "failed" | "cancelled",
                                   "assisted": true | undefined, "token": "agenthub-launch:…" | undefined, "url": "codex://threads/new?…" | undefined,
                                   "sessionId": "codex:…", "pid": 4242, "logFile": "~/.agenthub/spawned/run-r1-reviewer-….log", "command": "codex exec --json …",
                                   "startedAt": …, "registeredAt": …, "readyAt": …, "exit": { "code": 0, "signal": null, "at": … } | null,
                                   "killed": { "at": …, "why": "run startup failed" } | undefined, "error": "…" | null } },
  "workspace": null | { "mode": "shared-worktree" | "role-worktrees", "root": "/Users/me/git/app", "repoName": "app", "base": "main", "baseCommit": "<40 hex>",
                        "trees": [ { "roles": ["implementer", "reviewer"], "branch": "codex/implement-review-ab12", "path": "/Users/me/git/app/.worktrees/codex-implement-review-ab12",
                                     "state": "planned" | "created" | "failed" | "not-created", "createdAt": …, "error": "…",
                                     "residue": { "branch": true, "path": true, "registered": true } } ] },   // residue (failed trees): what git and the disk still hold, checked after the failure or a restart
  "step": "review", "expecting": { "stepId": "review", "sessionId": "codex:…" }, "visits": { "review": 2, "fix": 1 },
  "createdAt": …, "endedAt": null, "outcome": null | "approved" | "failed" | "stopped",
  "history": [ { "ts": …, "step": "implement", "role": "implementer", "sessionId": "claude:…", "event": "started" | "message" | "checks" | "routed" | "delivered",
                 "message": "turn-final text", "checks": [ { "id": "tests", "label": "Tests pass", "pass": true, "detail": "…", "ms": 1200, "skipped": false } ],
                 "route": { "to": "fix", "by": "verdict" | "checks" | "llm" | "default" | "exhausted", "reason": "…" }, "transport": "stop-hook" } ] }
```

### Structured artifacts (schema checks, `route.field`, `run.artifacts`)
A check of type `schema` — `{ "type": "schema", "schema": "review.v1", "strict": false? }` — takes the final fenced ```` ```json ```` block of the turn-final message (fences are tracked, so a `sh` block before it cannot hide it; an untagged block counts, a block tagged with another language does not; the whole message counts when it is bare JSON). The final block decides: when it does not parse, or its closing fence is missing, the check fails with that reason and never substitutes an earlier block. It validates the block against `flows/schemas/<id>.json` (a JSON-schema subset: type, properties, required, items, enum, const, pattern, min/max; plus cross-field rules: a `changes_requested` review needs items, an `approve` cannot carry a blocker, plan `dependsOn` must name existing steps, a design decision must name an option) and, when valid, stores it on the run. With `strict: false` a message without a block is a skipped check (plain-text reviews keep working through the regex verdict); with the default a missing block fails the check, whose detail lists the problems one per line for the "fix the format" step (`{{checks}}`). When a schema check fails (a block was present but invalid, or missing in strict mode), the route skips `verdict` and `llm` for that turn: the format must be repaired before any regex or model can approve. A step's `maxVisits` limit does not block the destinations listed in its `progress` array (forward progress such as `implement`, and the format-repair step, which has its own limit), so an approval on the last permitted round still goes through. A repair step names the step it repairs in `budgetOf`: a corrected review is routed under that step's round budget, so a `changes_requested` fixed after the last permitted round goes to `onExhausted`, not into another cycle, while a corrected approval or a valid plan still proceeds.
```json
"artifacts": { "plan":   { "kind": "plan", "step": "plan", "role": "planner", "sessionId": "claude:…", "round": 1, "ts": …, "value": { "schema": "plan.v1", "title": "…", "goal": "…", "steps": [ { "id": "s1", "title": "…", "files": [ { "path": "…", "change": "…" } ], "details": "…", "verify": "…", "dependsOn": [] } ], "verification": ["…"], "risks": [], "openQuestions": [] } },
               "design": null | { … "value": { "schema": "design.v1", … } },
               "reviews": [ { "kind": "review", "step": "plan-review", "role": "reviewer", "round": 1, "ts": …, "subject": "plan" | "code" | "design", "verdict": "approve" | "changes_requested" | "blocked", "items": 2,
                              "value": { "schema": "review.v1", "subject": "plan", "verdict": "changes_requested", "summary": "…", "items": [ { "id": "r1", "severity": "blocker" | "major" | "minor" | "nit", "kind": "bug" | "missing-test" | "design" | "security" | "performance" | "correctness" | "clarity" | "scope" | "question" | "other", "file": "src/x.js" | null, "lines": [10, 12] | null, "step": "s2" | null, "title": "…", "detail": "…", "suggestion": "…" | null } ], "notes": null } } ] },
"lastArtifact": { "kind": "review", "step": "plan-review", "value": { … } }   // this turn's validated artifact, what route.field reads
```
A step with `"gate": true` or `"gate": { "param": "humanReview", "values": ["plan", "all"] }` pauses the run after a valid review when the gate is on (the param equals one of the values, or is truthy when no values are given): `status` becomes `paused`, `expecting` is `null`, nothing is delivered, and `run.gate` holds the editable copy:
```json
"gate": { "step": "review", "sessionId": "codex:…", "role": "reviewer", "since": …, "route": { "to": "fix", "by": "field", "reason": "…" },
          "message": "the reviewer's turn-final text", "checksText": "…", "original": { review.v1 as sent }, "review": { review.v1, the copy to edit } }
```
`POST /api/runs/:id/gate` with `{ "action": "pass" | "approve" | "return", "review": { …edited review.v1; an item with "dropped": true is removed… }, "note": "…" }` resumes it: `pass` validates the edited review (schema + cross-field rules), appends `Owner note: …` to its `notes`, replaces the stored review (the original is kept as `original`, the differences as `edits: { removed, changed, added }`, `editedBy: "owner"`) and routes on its verdict through the step's `route.field.map`; `approve` does the same with the verdict set to `approve`; `return` delivers the note to the reviewer and waits for a new review at the same step (no new visit). 409 when the run is not paused, 400 for an invalid edit or action. History gets `paused`, `resumed` (or `returned`) and a `routed` entry with `by: "owner"`. `stop` and `advance` work on a paused run (an unknown advance target is refused without touching the pause); a paused run raises no stall alert but keeps its bindings (its sessions cannot be bound to another run), keeps launched roles held, survives a hub restart, and `pass`/`approve` are routed exactly as the reviewer's turn would be (field map, visit and round limits included), so the owner can amend a review but not skip a limit.

History gets an `artifact` event per validated block (`kind`, `note`). Prompt templates can use `{{artifacts.plan}}` and `{{artifacts.design}}` (the latest stored, rendered as markdown), `{{artifacts.review}}` (the review that caused this transition, rendered; empty when the turn's review was plain text, so `{{artifacts.review|message}}` falls back to the text and never to an older structured review), `{{artifact}}` (this turn's) and `{{blueprint.plan}}` / `{{blueprint.review}}` / `{{blueprint.design}}` (the format guides from `flows/blueprints`). Schemas and blueprints are built in; a flow that names an unknown schema is rejected by validation.

### Digest and Alert
```json
{ "ts": …, "text": "markdown, ≤150 words: what every live session is doing, what needs a human", "model": "openai-codex/gpt-5.4-mini" }
{ "id": "a1", "ts": …, "level": "info" | "warn", "sessionId": "claude:…" | null, "runId": "r1" | null, "title": "Reviewer needs a human", "detail": "…", "acked": false }
```

## Endpoints

### State
* `GET /api/state` → `{ hub: { version, startedAt, home, holds: [], mailboxes: [], liveStreams, llm: { enabled, model, reason, calls, errors, cost } }, sessions: SessionSummary[], runs: Run[] (newest first, no flow snapshot), flows: Flow[] (definitions), repos: Repo[], digest: Digest|null, alerts: Alert[] (unacked first) }`
* `GET /api/log` → `[{ ts, text }]` last 300 hub log lines
* `GET /healthz` → `{ ok, version }` (no auth)

### Sessions and conversations
* `GET /api/sessions/:id` → SessionSummary (its `run` is the short `{id, flowId, role, step, status}` summary) + `messages: Message[]` (the latest ≤ 400, text clipped at 40,000 characters) + `outbox: [...]` + `archive: { total }` (messages in the archive) + `runDetail: Run|null` (the full run with history, when the session is in a running flow)
* `GET /api/sessions/:id/messages?before=<id>&after=<id>&limit=100` → `{ items: ArchivedMessage[], hasMore, total }` — the session's full history from the archive, paged like the run messages
* `GET /api/messages/:id` → one ArchivedMessage (full text)
* `GET /api/sessions/:id/transcript?limit=300` → `{ entries: TranscriptEntry[], total, file }` or `{ entries: [], error }` (read live from the CLI's file; the run archive keeps its own copy)
* `POST /api/sessions/:id/send` `{ text, kind?: "hub" }` → `{ ok, transport }` — deliver an instruction to this session (held Stop hook → mailbox → codex queue → next prompt)
* `POST /api/sessions/:id/release` → release a held Stop hook (session goes idle)
* `POST /api/sessions/:id/mute` `{ muted: boolean }` → `{ ok, muted, flushed }` — muted: turn-final messages are not relayed into flows and deliveries wait in the outbox (transport `muted`); unmuting flushes through the mailbox or Codex queue when the session is idle (`flushed` names the transport or is null)
* `POST /api/sessions/:id/name` `{ name }` → rename in the hub
* `POST /api/sessions/:id/summarize` → force an LLM summary refresh → `{ summary }`
* `POST /api/sessions/:id/topic` `{ label }` → `{ topic }` — set the topic by hand (`source: "user"`; empty = Uncategorized; a generation queued or running before the edit is discarded when it lands, success or failure); `{ refresh: true }` → `{ queued, topic, topicState }` — regenerate it with the hub's LLM (409 when the LLM is off). A topic is generated once per session, after a turn, from what it was asked to do: its run's task, its first prompts and the instructions the hub delivered to it (never from the rolling summary, whose headline changes, nor from the hub's READY startup prompt). A session with nothing to go on yet is tried again after its next turn; once it has a topic, the topic stays until renamed or regenerated.
* `POST /api/topics/generate` `{ ids?: [sessionId], limit?: 25, retry?: false }` → `{ queued, remaining }` — queue topics for sessions without one (most recent first, at most `limit` ≤ 100, one at a time). Sessions whose generation failed or that have no prompt to go on are skipped unless `retry`. Loading the hub never generates topics for historical sessions. 409 when the LLM is off.
* `POST /api/messages/:id/summary` → `{ summary: { status: "pending" } }`, or `{ summary: { status: "deferred", error } }` when the queue is full (nothing was queued; ask again later) — ask for a hub summary of one run message again (after an error, or to regenerate); 409 for a message that has none (short, relayed, not in a run) or when the LLM is off
* `DELETE /api/sessions/:id` → forget: hidden from the hub's lists, its hold released and its run stopped; archived messages and cached transcript entries are kept (run history still shows them). A later hook with the same id brings the session back with its archived history.

### Flows and runs
* `GET /api/flows` → Flow[]; `GET /api/flows/:id` → Flow
* `PUT /api/flows/:id` body Flow → save a user flow (stored in `~/.agenthub/flows/<id>.json`); `DELETE /api/flows/:id` (user flows only)
* `POST /api/runs` `{ flowId, bindings?: { role: sessionId }, launch?: { role: { provider: "claude-cli" | "codex-cli", cwd, model?, sandbox?: "workspace-write" | "read-only" | "config", permissionMode?: "auto" | "acceptEdits" | "plan" | "dontAsk" | "manual", hold?: true } }, params: {…}, hold?: boolean, workspace?: { mode, root, base?, branch?, suffix?, baseCommit? } }` → Run. Every role is either bound to an existing live session (`bindings`, unchanged from v2) or launched fresh (`launch`), never both.
  * `model`: passed to the CLI as `claude --model <model>` / `codex exec -m <model>` (letters, digits and `. : / @ [ ] -`); omitted = the CLI's configured default, and no flag is passed. The session's `requestedModel` records it; its `model` is what the session itself reports.
  * `workspace` (where the fresh roles work): `mode: "folder"` (default; each fresh role uses its own `cwd`, unchanged), `"shared-worktree"` (one new worktree and branch for every fresh role: they see each other's uncommitted changes) or `"role-worktrees"` (one per fresh role: isolated; a commit stays on its own branch, so another role sees it only after it is merged or cherry-picked into that role's branch, or handed over as a patch). `root` is any path inside the repository (resolved to its main checkout); `base` defaults to the repository's default branch; `baseCommit` (the commit a preview showed) pins it: if `base` names another commit by now, the start is refused with 400 before anything is created; `branch` defaults to `codex/<flowId>-<suffix>` (per role: `<branch>-<role>`); without `branch` and `suffix` the hub picks a random suffix that no existing branch or folder uses, so runs relying on the defaults never collide (the plan returns the `suffix` and `branch` it used: pass the suffix back to get the same names again); trees go to `<main checkout>/.worktrees/<branch with / → ->`. Everything is validated before anything is created or launched (400 `workspace: …`: not a repository, unknown base, a branch that already exists, a path that exists). Then the trees are created (`git worktree add -b <branch> <path> <base commit>`, so they hold the committed base, not uncommitted changes of a checkout), recorded in `run.workspace`, and each fresh role is launched in its tree; bound sessions keep their own folders. A tree that cannot be created fails the run's startup; trees already created, and whatever a failed creation left behind (e.g. a failing `post-checkout` hook leaves the tree and branch registered), are kept and listed in the failure note; trees never attempted are `not-created`. Stopping the run while its trees are being created stops before the next tree (each finished tree is saved as it lands). The hub never removes, force-removes or merges a run's trees or branches, not on failure, stop or end, and a hub restart while starting reports what was created.
  * Only `bindings`: the run starts immediately (status `running`, first step's prompt delivered), as before.
  * With `launch`: the run is `starting`. The hub starts one process per launched role (`claude -p --session-id <uuid> --output-format stream-json --permission-mode <mode> --settings {hooks}` / `codex exec --json --skip-git-repo-check --dangerously-bypass-hook-trust -C <cwd> --sandbox <mode> -c hooks.*`), each with a READY prompt. A launch is registered by its first hook (Claude: the hub-chosen session id; Codex: `AGENTHUB_LAUNCH_ID`, forwarded by the hook client). When every role has registered the run becomes `running` and enters its first step. The READY turn is never routed (its message carries `meta.launchReady`); a step prompt queued meanwhile waits for that turn's Stop. Launched roles are held by default (their Stop hook stays open between steps, so the one-shot CLI keeps running); the run's `hold` applies to bound sessions.
  * Startup fails visibly — status `failed`, a `launch-failed` history entry with the reason (and the process's last output), an alert — when a process cannot be started (502-class error text), exits before registering, or sends no hook within `AGENTHUB_LAUNCH_TIMEOUT_SECONDS` (120). Then every process the run launched is stopped (SIGTERM, SIGKILL after 3 s) and its sessions marked ended: no launched agent is left running unbound. Stopping a `starting` run does the same; a hub restart fails a run that was still `starting` and stops its processes (after checking the pid still runs that agent).
  * Policy: Claude's `permissionMode` defaults to `auto` (Claude Code's classifier-reviewed mode: routine commands such as `npm test` run without a terminal prompt, risky ones are refused; with `acceptEdits` an unattended `-p` session is denied every shell command your settings do not allow, e.g. `npm test`); `plan` is read-only; `bypassPermissions` is refused. Codex always gets an explicit `--sandbox` with an allowed mode (`workspace-write` or `read-only`), so neither the config nor a profile can widen it: by default the top-level `sandbox_mode` of `~/.codex/config.toml` when that is an allowed mode, otherwise `workspace-write` (a bare `codex exec` would be read-only). `sandbox: "config"` uses the configured mode and is refused with 400 when the config sets a mode that is not allowed (e.g. `danger-full-access`). `danger-full-access` is refused; approval settings are never passed or bypassed. `--dangerously-bypass-hook-trust` only lets the hub's inline hooks run.
  * Errors: 400 for unknown roles or providers, a role both bound and launched, a bad cwd (missing, home, `/`), a refused sandbox or permission mode.
  * `hold` defaults to the flow's `hold` (false for all built-ins): with hold, a bound session's Stop hook is kept open while the partner works; without, it goes idle and the partner's answer arrives by mailbox / Codex queue / next prompt
  * Assisted desktop roles (`provider: "codex-app"` or `"claude-desktop"`): nothing is started. The launch record gets `state: "awaiting-user"`, a startup `token` (`agenthub-launch:<id>`) and a `url` — the documented deep link `codex://threads/new?path=<cwd>&prompt=<READY prompt + token>` (ChatGPT/Codex app) or `claude://code/new?folder=<cwd>&q=<…>` (Claude desktop). Both only prefill: the user opens the link from the run page and presses Send (Claude desktop also asks to confirm the folder). The role registers when a hook's prompt (UserPromptSubmit) contains the token, so the app's hooks must be installed and allowed. No `model`/`sandbox`/`permissionMode` is applied (the app's own settings rule), the Stop hook is not held (the app keeps the thread open), and on startup failure the hub cannot stop the app's thread. Runs with an assisted role wait up to `AGENTHUB_ASSISTED_LAUNCH_TIMEOUT_SECONDS` (900). CLI providers stay the automatic default.
  * Holding: every launched CLI role is held whenever it is idle while the run is starting or running, so it survives until its first assignment and between steps. In a run with `hold: true`, a bound session that ends a turn while the run is waiting on another role is held too (it gets its next step through that hook instead of going idle).
* `POST /api/runs/plan-workspace` `{ flowId, roles: [fresh roles], workspace }` → `{ mode, root, repoName, base, baseCommit, branch, suffix, trees: [{ roles, branch, path, problems }], errors }` — the exact trees a `POST /api/runs` with the same `workspace` would create, without creating anything (the start re-checks)
* `GET /api/launch/models` → `{ claude: Catalog, codex: Catalog, desktop: "…" }`, Catalog = `{ configured: { model, source } | null, choices: [{ id, label, description?, source: "cli-help" | "local-cache" | "config" | "seen" }], note, cache?: { fetchedAt, clientVersion } }` — launch choices from local sources only: the configured default (`~/.claude/settings.json` `model` or `ANTHROPIC_MODEL`; top-level `model` of `~/.codex/config.toml`), Claude's aliases quoted in `claude --help` (run once), Codex's own model cache `~/.codex/models_cache.json` (entries with `visibility: "hide"` left out, also when a session reported one) and models seen in this hub's sessions (helper threads excluded). It is not a current remote catalog. Desktop apps choose their model in the app.
* `GET /api/launch/providers` → `[{ id, agent, kind: "cli" | "desktop", label, available, assisted?, detail, … }]` — `claude-cli` and `codex-cli` (automatic; available when on the hub's PATH; `codex-cli` reports `configuredSandbox` / `defaultSandbox`), and the assisted desktop entries `codex-app` and `claude-desktop` (`available` = the app is in `/Applications` or `~/Applications`).
* `GET /api/runs` → Run[] (history included, flow snapshot omitted); `GET /api/runs/:id` → Run with `flow` (the immutable definition snapshot taken when the run started), `bindingHistory: [{ runId, role, sessionId, boundAt, unboundAt, launched }]` and `archive: { messages: <count> }`
* `GET /api/runs/:id/messages?before=<id>&after=<id>&limit=100` → `{ items: ArchivedMessage[], hasMore, total, sessions: { [sessionId]: { agent, name, status, forgotten } }, run: { id, status, deleted } }` — the run's messages, oldest first within the page; without `before`/`after` the newest page; page backwards with `before=<items[0].id>`. Works after the sessions were forgotten and after the run was deleted. `limit` ≤ 500.
* `GET /api/runs/:id/transcript?before=<id>&after=<id>&limit=100&includeMatched=1` → same envelope with TranscriptCacheEntry items (paged like `/messages`; `after` returns the page right after that id, oldest first — the UI pages forwards with it after a burst or reconnect; with `after`, `hidden: [id…]` lists Stop copies that an entry after that id now stands in for, so a client drops them)
* `GET /api/runs/:id/transcript/:entryId` → one TranscriptCacheEntry (404 when it belongs to another run)
* `GET /api/runs/:id/summaries?since=<ms>&sinceId=<messageId>&limit=500` → `{ items: [{ id, sessionId, summary: HubSummary }], hasMore, next: { since, sinceId } }` — hub summaries of the run's messages written after the cursor, in write order (time, then message id; write times are strictly increasing), at most `limit` ≤ 500. Pass `next` back for the following page; repeat while `hasMore`. Start with `since=0&sinceId=0`.
* `POST /api/runs/:id/task-summary` `{ retry?: boolean }` → `{ summary: TaskSummary }` — ask for the hub's summary of the run's task (see below). Without `retry` a stored summary or error is returned as it is and a queued or running job is joined; `retry: true` generates a new one. 409 when the run has no task to summarize (none, empty or short) or the hub's LLM is off; `status: "deferred"` when the queue is full. The UI sends it when someone opens a run whose summary is `none`; new runs are queued when they start.
* `POST /api/runs/:id/stop` → stop (releases holds; a `starting` run also stops the processes it launched); `POST /api/runs/:id/advance` `{ stepId }` → force-route to a step now; `POST /api/runs/:id/swap` `{ a: role, b: role }` → swap two role bindings (running runs only; recorded in `bindingHistory`); `POST /api/runs/:id/retry-checks` → re-run the current step's checks
* `POST /api/runs/:id/delete` → stop and hide the run (soft delete: its row, snapshot and archive stay in `state.db`; `GET /api/runs/:id` answers 404, `/messages` and `/transcript` keep working)
* `POST /api/runs/:id/message` `{ role, text }` → send an ad-hoc message to a role's session inside the run context

### Repos and worktrees
* `GET /api/repos` → Repo[] (derived from sessions' repo roots + repos added with `POST /api/repos`, kept in `state.db`)
* `POST /api/repos` `{ root }` → add a repo to watch; `DELETE /api/repos?root=…`
* `POST /api/repos/refresh` `{ root? }` → refresh now
* `POST /api/repos/worktrees` `{ root, branch, base?: "main", path? }` → create a worktree (`git worktree add`) → `{ path, branch }`
* `DELETE /api/repos/worktrees` `{ path, force? }` → remove a worktree
* `POST /api/spawn` `{ agent: "claude"|"codex", cwd, prompt, model?, background?: boolean, worktree?: { root, branch, base? } }` → `{ pid, logFile, command, cwd, model, hooksInline }` (`model` → `--model` / `-m`; the hook client reports it back as the session's `requestedModel` through `AGENTHUB_REQUESTED_MODEL`) — start a new headless session, optionally in a fresh worktree. The hub passes its hooks inline (`codex exec -c hooks.<Event>=…`, `claude -p --settings {hooks}`), so spawned sessions report to the hub even without a global hook install.

### LLM
The hub's own LLM (`AGENTHUB_MODEL`, see `server/llm.mjs`) writes the digest, turn evaluations, rolling session summaries, topics and hub summaries of run messages. Tests replace it with canned replies through `AGENTHUB_TEST_LLM=<file.json>` (`{ rules: [{ match, reply | error, delayMs? }], default, log }`; tests only).
* `GET /api/llm` → llm status
* `POST /api/llm/ask` `{ question }` → `{ answer }` — answers about current sessions/runs (hub builds the context from summaries, digest, run states)
* `POST /api/digest/refresh` → Digest
* `POST /api/alerts/:id/ack` → ok; `POST /api/alerts/ack-all`; `DELETE /api/alerts` (clear all)

### Hooks (used by the agents, not the UI)
* `POST /hook/claude`, `POST /hook/codex` — hook JSON in, hook decision out
* `GET /mailbox/:id?wait=ms` — long-poll used by the Claude mailbox hook
