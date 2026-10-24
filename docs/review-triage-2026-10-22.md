# Review triage, 2026-10-22

Source: the Opus review of agenthub (139 findings: 1 critical, 9 high, 50 medium, 79 low).
This is my own pass over it on branch `feat/unhold-mute-ui-tests` at a3e51b9. I re-read the
code behind every item below and reproduced the ones that could be reproduced in a minute
(Node 24.20, macOS, scripts in the session scratchpad). Severity is mine, not the review's;
review ids are given where I am sure of them.

- **P1**: security hole, hub crash, a message or turn silently lost, or a shipped feature that cannot work.
- **P2**: wrong behaviour in a realistic situation, with a workaround or a bounded cost.
- Everything else is listed at the end with the reason it waits.

## P1

### 1. Any web page can drive the hub, and any hostname reaches it (F1)
Verified: `server/hub.mjs:34` makes the token empty by default and `authorized()` (`:517`)
accepts everything when it is empty; the request handler never looks at Host, Origin or
Sec-Fetch-Site; `json()` (`:515`) parses the body whatever the Content-Type. Reproduced
against a test hub:
- `GET /api/state` with `Host: evil.example` → 200 with the full state, every transcript included (DNS rebinding reads it all).
- `POST /api/sessions/claude:s1/send` with `Origin: http://evil.example` and `Content-Type: text/plain` (a shape browsers send without a CORS preflight) → 200, message queued for the session.

So a page open in the browser can send prompts to any session, start runs and spawn
`claude`/`codex` in any existing directory with any prompt.

Fix: reject a Host that is not loopback or the configured host (400); reject a foreign Origin
or `Sec-Fetch-Site: cross-site` (403); require `Content-Type: application/json` on every
non-GET (415). The hook client and the UI already send JSON without a foreign Origin.
Tests for all three.

### 2. One malformed request line kills the hub (F19/F20)
Verified: `server/hub.mjs:534` runs `new URL(req.url, …)` outside the `try`; Node's parser
passes `//[` through to the handler and `new URL` throws `ERR_INVALID_URL` on it.
Reproduced: `GET //[ HTTP/1.1` to a test hub → no answer, the process exited with code 1
(unhandled rejection), `/healthz` gone. There are no process-level `unhandledRejection` /
`uncaughtException` handlers, so any stray rejection does the same (several async calls run
un-awaited, `enrich()` from `upsert()` for one).

Fix: parse inside the `try` (400 for a bad URL, 400 for bad JSON); process-level handlers
that log and flush state instead of exiting; an `error` listener on every child process (3).

### 3. Spawning an agent whose binary is not on PATH crashes the hub (F13)
Verified: `spawnSession()` in `server/adapters.mjs` attaches no `error` listener to the child;
Node turns ENOENT into an unhandled `'error'` event, which throws (reproduced:
`spawn('no-such-binary-xyz')` → "Unhandled 'error' event", process gone). A hub started from
launchd or a shell whose PATH lacks `claude`/`codex` dies on the first Spawn click.

Fix: resolve on `'spawn'`, reject on `'error'` with a 502 and the reason. Adapter side
applied; the hub route must `await` it.

### 4. An abandoned held Stop hook is never noticed; the next message to that session vanishes (F2)
Verified: `waitForHold()` (`server/hub.mjs:288`) registers `req.on('close')` after the body
has been consumed. On Node 24 that listener never fires, neither while the client waits nor
when it disconnects (only `res`/socket `'close'` fire; test script in the scratchpad). So when
Claude Code drops the hook (Esc, timeout, new prompt) the hold entry stays until
`HOLD_MAX_MS`, and `deliver()` (`:262`) resolves the dead entry with the next message: it is
logged as delivered via `stop-hook`, nobody receives it, the run waits forever.

Fix: watch the response (`res.on('close')`, `res.destroyed`); `deliver()` treats a dead hold
as absent and falls through to mailbox/outbox; any other event from the session (a new prompt
proves the hook is gone) releases its hold. Test: client aborts the held request, then a
delivery lands in the outbox instead of the void.

### 5. A session that was busy when its step prompt arrived has its next unrelated turn routed as the answer (F3)
Verified: `deliver()` queues the prompt as `outbox-at-stop` when the target is working
(`server/hub.mjs:267`); the Stop handler (`:361`) calls `flows.onStop()` before
`takeOutbox()`, and `onStop()` (`server/flows.mjs:249`) picks the run from `expecting.listen`
alone, without checking that the prompt was ever delivered. Scenario: the implementer hands
off while the reviewer is mid-conversation with you; the reviewer's next turn-final message,
about something else, becomes "the review", goes through checks and routing, and only then
does `takeOutbox()` inject the real review prompt into a session whose run has already moved
on, so the real review is never routed. Any run bound to non-idle real sessions hits this.

Fix: outbox items carry `runId` and `type`; `onStop()` ignores a Stop while that run's step
prompt is still queued for the session. Engine side applied; outbox typing pending.
Test: busy target, unrelated Stop, nothing routed; delivered prompt, Stop, routed.

### 6. The relay flow wakes two idle sessions at each other until the counter runs out (R1.1)
Verified: `flows/relay.json` steps `a`/`b` listen to both roles and route by speaker to the
other; `deliver()` wakes an idle Claude session through its mailbox poller
(`server/hub.mjs:265`), which starts a turn; that turn's Stop is relayed straight back. With
user-level hooks (installed on this machine) and two idle sessions: 50 forwarded messages per
side by default, up to about 100 unattended agent turns from one click, while the flow's
description promises "nobody is held".

Fix: a `passive` step flag honoured by `deliver()` (record and queue for the next prompt or
next Stop; never wake via mailbox or Codex queue; no "unreachable" alert); relay's steps are
passive, other flows keep waking. Flow file and engine applied; hub side pending.

### 7. A new flow cannot be saved from the UI's own template (F12)
Verified: `ui/lib/flowcheck.js:125` (the template) writes `route.verdict` as a map;
`validateFlow()` at HEAD does `(s.route?.verdict || []).map(...)` and throws
`TypeError: map is not a function` (reproduced with the template's shape) → 500 from
`POST /api/flows`. The UI checker accepts both shapes and the mock server's flows use the map
shape, so the UI tests pass against the mock while the real hub rejects every flow created
from the template.

Fix: template in array form; `validateFlow()` type-checks route fields and compiles regexes,
returning 400 with the reason; mock flows converted. Applied. Test: post the template to a hub.

### 8. "Remove worktree" in the UI always fails (F11)
Verified: `ui/views/repos.js:146` sends `{ path, force }`; the DELETE handler requires a known
`root` and answers 400 "known root and path required".

Fix: the UI sends `root`; the hub also derives the root from the worktree path when it is
missing. UI side applied; hub side pending. Test: DELETE with path only.

## P2

### 9. Prototype pollution through the session id in the URL mutes every session (R2.1)
Verified: `sessionById()` (`server/hub.mjs:531`) does `hub.sessions[decodeURIComponent(id)]`.
Reproduced: `POST /api/sessions/__proto__/mute {muted:true}` → 200; afterwards a message to a
session that was never muted was queued with transport `muted`. Local clients only once item 1
lands, hence P2.

Fix: validate ids (character set, `Object.hasOwn`) wherever a path id or a hook `session_id`
is looked up.

### 10. Every Stop hook stays blocked for the whole check run, even for runs without hold (F27)
Verified: the Stop handler awaits `flows.onStop()` (`server/hub.mjs:361`), which runs the
step's shell checks (`npm test`, minutes) before the hook gets its answer; until then the turn
has not ended and the agent sits in the hook spinner. Unhold-by-default was meant to end
exactly that.

Fix: for runs without hold, answer the hook once the synchronous part (item 5's busy check)
is done and route in the background; runs with hold keep awaiting. The outbox is still drained
at the Stop.

### 11. A timed-out check leaves the test processes running and the run stuck (F10)
Verified: `runShell()` kills only `sh` (`child.kill`, not the group) and resolves on
`'close'`, which waits for every grandchild to release the pipes. Reproduced:
`sh -c 'sleep 2 & echo hi'` → sh exits at 5 ms, `'close'` at 2009 ms; SIGKILL on `sh` left
`sleep 5` running. A hanging `npm test` ignores the timeout until its own children exit, and
the kill leaves them behind.

Fix: spawn detached (own process group), kill the group on timeout, resolve on `'exit'`
(output is captured as it comes), strip the hub token from the check environment. Applied.

### 12. Hook output is cut at 64 KiB on macOS (F7)
Verified: `node -e "process.stdout.write('x'.repeat(1<<20)); process.exit(0)" | wc -c` →
65536 on this Mac; `hooks/hook-client.mjs` writes the decision then exits at once.
`takeOutbox()` joins every queued item and the outbox keeps the raw text, so two queued
reviews exceed the buffer: Claude/Codex get cut-off JSON, ignore it, and the messages are
gone (already taken from the outbox).

Fix: exit from the write callback; cap one delivery at 40 KB with a note pointing at the hub.
Hook side applied; the cap is pending.

### 13. Queued step prompts outlive their run (F16)
Verified: `finish()` (`server/flows.mjs:237`) clears `runId` and releases holds but leaves
`s.outbox` alone; `takeOutbox()` injects the dead run's instruction at the session's next Stop
or prompt.

Fix: `finish()` drops that run's queued step prompts (marked `cancelled`), keeps the terminal
note. Engine side applied; the hub method is pending.

### 14. Stop, advance or swap during a check still routes the old turn (F5)
Verified: `onStop()` reads `run.expecting` once, awaits checks and routing (minutes), then
enters the routed step without re-checking `run.status` (`server/flows.mjs:257-263`).
`stop()` sets `stopped`, the in-flight `onStop()` then delivers a step prompt from a stopped
run; two Stops from two listened sessions route concurrently.

Fix: a generation counter bumped by every transition and re-checked after each await; a
per-run routing lock. Applied.

### 15. The mailbox poller dies on any non-OK answer (F18/F47)
Verified: `hooks/mailbox.mjs:53` exits on `!r.ok`. A hub restart, or the race where the
SessionStart mailbox hook polls before the SessionStart POST has registered the session
(404), silently kills the wake path for that session until its next Stop; deliveries fall
back to "next prompt" and raise an "unreachable" alert.

Fix: retry with backoff; exit only on 409 (replaced) or 410 (session ended); the hub answers
410 for ended sessions. Poller side applied; the 410 is pending.

### 16. A mailbox poll drains messages that were queued to wait for the turn end (F44)
Verified by reading: the GET handler (`server/hub.mjs:554`) calls `takeOutbox()` whatever the
session's status. The SessionStart poller re-polls every 25 s during a turn, so a message
queued as `outbox-at-stop` for a working session is handed to the next poll and injected
mid-turn through the asyncRewake hook; at a Stop the two hooks race for the same text.

Fix: a poll drains only when the session is idle, not mid-Stop, not muted.

### 17. Sessions started in a subdirectory of a repo are mis-grouped (F14)
Verified: git prints `--git-common-dir` relative to the cwd (`../.git` from `repo/sub`,
checked); `server/adapters.mjs:42` resolved it against the repo root → `/.git` → mainRoot
`/`, an empty project name, and the session shown as a worktree. Any
`cd packages/x && claude` session hits it.

Fix: resolve against the cwd. Applied.

### 18. The hub's git commands can take the agent's index lock (F40)
Verified: with stale stat information a plain `git status` rewrites `.git/index` (index mtime
changed); with `GIT_OPTIONAL_LOCKS=0` it does not (checked). The hub refreshes repos after
every turn, which is exactly when the agent commits, so the agent sees sporadic "index.lock
exists" failures.

Fix: `GIT_OPTIONAL_LOCKS=0` on every hub git call. Applied.

### 19. Every idle session shows "Needs you" after a minute (R1.9)
Verified: `server/hub.mjs:393` turns `idle_prompt` into attention; the Claude Code hooks
reference says `idle_prompt` is sent about 60 s after Claude finishes responding when nothing
was typed since, which is every idle session (confirmed on the docs page).

Fix: only `permission_prompt` and `elicitation_dialog` set attention.

### 20. Spawned Claude sessions are one-shot and cannot be woken (R1.7)
Verified: `server/adapters.mjs:164` defaults to `claude -p` (exits after one answer, so it
cannot take part in a flow), and the inline hooks contain no mailbox hook, so even a `--bg`
session cannot be woken.

Fix: default to `claude --bg` with the mailbox hook inline; `-p` only when
`background: false` is passed. Applied; still to check by hand that `--bg` takes `--settings`
and reports through the hooks.

## Bundled with the above (small, same code)
- Superseding dropped manual notes too (F4): `deliver()` removed every queued item of the run, including a note typed in the UI (`type: 'manual'`); now only step prompts supersede step prompts.
- Interrupt did not flush the outbox (F17); `bun test` instead of `bun run test` (F42); `muted`/`cancelled` transports had no UI label (F56); an aborted model call counted as a verdict (F34); non-string hook fields crashed `preview()` (R1.2); spawn now refuses a missing directory, `~` and `/` (part of F15); relay's parameter label said "messages" without "per side".

## Not in this round
- F15 (arbitrary cwd and prompt for spawn) is by design for a local tool and reachable only by local clients once item 1 lands.
- The rest of the review's medium and low items: state-view size and polling cost, UI polish, docs wording, naming. None loses a message or crashes the hub.

## Status (end of the round)
- Everything above is applied on `feat/unhold-mute-ui-tests`; `docs/findings.md` section 11 summarises the changes.
- Regression tests: `test/review-fixes.test.mjs` (11 tests), plus the relay, restart and malformed-body tests rewritten for the new semantics.
- Found on the way: `enter()` set `run.step` before its delivery `await` and `run.expecting` after it, so a save or restart in between persisted an inconsistent run; both now change together before any await.
- Item 20 verified by hand after the terminal login: a hub-spawned `claude --bg` session with inline hooks registered, reported its Stop and was woken through the mailbox (findings §11). Background sessions need a folder whose trust prompt was accepted; the hub now refuses the others with a 400 and alerts when a spawned process exits early.

## Status 2026-10-24 (re-checked against main @ 9ced82a and this machine)

The ten follow-ups listed on 2026-10-23, after the review round:

| # | Item | State |
|---|---|---|
| 1 | Duplicate project-level hooks in the first scratch workspace | **open** — its `.claude/settings.json` still carries the six hooks; `node install.mjs --project <that folder> --uninstall` removes them |
| 2 | Hub as a service | **done** — launchd agent `com.cristian.agenthub` (RunAtLoad, KeepAlive, logs in `~/.agenthub/service.*.log`), hub up since 07:33 today |
| 3 | Codex TUI hook trust | **done** — the six `[hooks.state]` entries the ChatGPT app wrote are keyed by the hooks file and event, the same table the TUI reads; not re-checked with a TUI start |
| 4 | State growth | **changed, retention still open** — state moved to SQLite with an append-only full-text archive (`state.db`, 48 MB after a day); nothing prunes ended or helper sessions or old archive rows |
| 5 | Liveness of discovered Codex threads | **open** — still inferred from file age; `thread/*` through the app's daemon was not tried (findings §14) |
| 6 | Untrusted folders at spawn | **open, less relevant** — launched roles now use `claude -p --session-id` / `codex exec` (findings §14), which need no folder trust; the `--bg` spawn path keeps its 400 |
| 7 | Hook trace rotation | **open** — `hooks.log` grows while `hooks.debug` exists |
| 8 | Posting a review to GitHub (`postToGithub`) | **open, unverified** |
| 9 | A held run with a ChatGPT-app thread | **open, unverified** — launched roles hold by default now, app threads still only via hooks |
| 10 | Token-less LAN binding | **open** — no token is required when `AGENTHUB_HOST` is not loopback |

Also verified today: `npm test` passes on this machine, 145 tests in 54 s (the §14 round could not run
it in its sandbox). The open items live in `docs/todo.md` from now on.
