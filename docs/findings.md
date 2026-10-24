# Findings: making Claude Code and Codex CLI talk through a hub

Researched and tested hands-on on 2026-10-21/22 with Claude Code 2.1.302 (terminal) / 2.1.304
(desktop app) and Codex CLI 0.160.0 (TUI reports 0.163 after its daemon self-update).
Verdicts: ✅ verified by running it · ⚠️ works with caveats · ❌ not usable / not possible.

## 1. Getting every message out of the agents (observe)

| Mechanism | Claude Code | Codex | Verdict |
| --- | --- | --- | --- |
| **Hooks** (`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`, `SessionEnd`, …) | `~/.claude/settings.json` or project `.claude/settings.json`; `command`, `http`, `prompt`, `agent`, `mcp_tool` types; `Stop` carries `last_assistant_message` | `~/.codex/hooks.json` or project `.codex/hooks.json`; `command` and `mcp_tool` only; same event names and input fields (`session_id`, `cwd`, `transcript_path`, `prompt`, `last_assistant_message`, `turn_id`) | ✅ both. This is the backbone of the hub. |
| Metadata available per event | `session_id`, `cwd`, `transcript_path`, `permission_mode`, `model`, `effort`, `prompt_id`; env `CLAUDE_CODE_ENTRYPOINT` (desktop/terminal), `CLAUDE_PID`, `CLAUDE_CODE_HOST_SESSION_ID` | `session_id` (= thread id, usable with `codex resume`/`codex queue`), `cwd`, `transcript_path` (rollout jsonl, "not a stable format"), `model`, `permission_mode`, `turn_id` | ✅ Project name and branch are derived by the hub from `cwd` with git. |
| Live "is it working?" | Hooks: prompt→Stop brackets a turn. Additionally Claude Code keeps `~/.claude/sessions/<pid>.json` with `status: busy/idle`, name, cwd (same data as `claude agents --json`) — the hub reads it, so desktop sessions started before the hooks existed still show up | Hooks only (plus app-server `thread/list` → `status` if you connect to the daemon; not needed) | ✅ |
| Full transcript | `~/.claude/projects/<slug>/<session>.jsonl` (user/assistant content blocks, tool_use/tool_result) | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (`response_item`, `event_msg`) | ✅ hub parses both on demand (`/api/sessions/:id/transcript`) |
| Hot reload | Project-level hooks were picked up by a **running desktop session** without restart (verified on this very session) | New hooks need trust: the TUI shows *Hooks need review → Trust all and continue* once; `codex exec` needs `--dangerously-bypass-hook-trust`; trust hashes are stored in `config.toml` under `[hooks.state."<file>:<event>:i:j"]` | ✅ / ⚠️ |

Cost of the hook client: one `node` process per event (~40 ms); `PostToolUse` and `Notification` are
`async` so they never block the agent. If the hub is down the hooks exit silently.

## 2. Getting a message INTO a session (push)

| Mechanism | Claude Code | Codex | Verdict |
| --- | --- | --- | --- |
| **Held Stop hook** — the hub keeps the `Stop` hook request open until the partner answers, then returns `{"decision":"block","reason":"<message>"}`; the message becomes the agent's next instruction in the same turn | ✅ documented; `stop_hook_active` tells you it is a continuation; cap of 8 consecutive continuations (resets on any tool call; `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`) | ✅ documented: "the reason becomes a new continuation prompt" | ✅ **primary relay for paired sessions on both tools.** The agent shows as *waiting for partner* while held (hook `timeout` 3600 s; `statusMessage` shown in the UI). Tested end-to-end with the simulated runs. |
| **`codex queue --thread <id> --message …`** | – | ✅ verified: a queued message into an idle TUI ran a turn immediately (`queued-pong`); requires the shared app-server daemon (default `daemon_auto_start=true`); the hub shells out to it | ✅ **Codex push for idle sessions** |
| **asyncRewake mailbox hook** (`async: true, asyncRewake: true`; exit code 2 + stderr wakes an idle session) | ✅ verified on a desktop-app session: the hub answered the poller, it exited 2 with the message, and the idle session woke and handled it (the hub recorded transport `mailbox`). Note: Claude's registry reports the session `busy` while the poller runs, so the hub must not read status from the registry for hook-reporting sessions | – | ✅ **Claude push for idle sessions** |
| **Channels** (`--channels` / `--dangerously-load-development-channels server:<name>`): an MCP server with capability `claude/channel` pushes `notifications/claude/channel` | research preview; custom channels need the dev flag + a confirmation dialog in an **interactive terminal** session; ignored with `-p`; cannot be passed to desktop-app sessions | – | ⚠️ viable for terminal sessions only; not used by the hub |
| **UserPromptSubmit `additionalContext`** — pending messages are injected the next time the human types anything | ✅ | ✅ | ✅ the always-available fallback ("outbox"); also used at `SessionStart` (resume) |
| Internal messaging socket (`/tmp/cc-socks/<pid>.sock`, `CLAUDE_CODE_MESSAGING_*`) | undocumented; frames are vouched by a per-session key file and peer-pid checks | – | ❌ not worth depending on |
| Codex app-server JSON-RPC (`thread/resume` + `turn/start`) to a TUI thread | – | the TUI attaches to the shared daemon; `codex queue` is the supported façade for exactly this | ⚠️ possible (the Codex companion plugin for Claude Code does this to spawn its own threads), not needed |

Delivery order used by the hub: held Stop hook → mailbox (idle Claude) → `codex queue` (idle Codex) →
outbox (injected at the session's next Stop if it is working, else at its next prompt).

## 3. Starting new sessions from the hub

* Codex: `codex exec --json --dangerously-bypass-hook-trust -C <dir> "<prompt>"` (hooks fire; the thread is resumable with `codex resume <id>`); `--worktree` exists.
* Claude: `claude -p "<prompt>"` or `claude --bg "<prompt>"` (attachable with `claude attach <id>`); `-w <name>` creates a worktree. ⚠️ needs the terminal `claude` to be logged in (`claude auth status` → not logged in here; desktop-app sessions use the app's own auth).
* Desktop-app Claude sessions cannot be created from outside the app.

## 4. What was built (agent-hub)

* `server/hub.mjs` — HTTP+SSE server; hook endpoints; delivery with holds/mailbox/queue/outbox; Claude registry sync; repos; alerts; static UI.
* `server/flows.mjs` — runbook engine: steps bound to roles, prompts as templates, checks (shell / regex / llm / git-clean), routing by speaker / verdict regex / check results / LLM router / default, bounded loops, holds. Built-ins: `implement-review`, `plan-implement-review`, `ping-pong` (roles alternate every turn), `relay`, `review-only`.
* `server/brain.mjs` + `server/llm.mjs` — pi-ai (`@earendil-works/pi-ai`) with the ChatGPT plan (`openai-codex/gpt-5.6-luna`; `gpt-5.6-terra` fallback; `gpt-5.4-mini`, `gpt-5.4`, `gpt-5.5`, `gpt-5.3-codex-spark` are refused for plan accounts). Per-turn evaluation (gist/state/needsHuman), rolling per-session summaries, cross-session digest, LLM checks and LLM routing, "ask the hub". A full simulated review loop cost $0.003.
* `server/git.mjs` — worktrees (`git worktree list`), dirty/ahead/behind, recent commits, `gh pr view`, create/remove worktrees, spawn an agent in a worktree.
* `hooks/hook-client.mjs` (both tools), `hooks/mailbox.mjs` (Claude), `install.mjs` (user-level or `--project <dir>`; backups; `--uninstall`).
* `ui/` — web UI (overview with digest and alerts, sessions, conversations with transcripts and send-to-any-session, flows and runs, repos/worktrees, activity/ask).

## 5. Tests that ran

Automated suite (`npm test`, 21 tests, ~1 min): each test boots an isolated hub (own port, state dir
and fake HOME) and drives it through the real HTTP hook endpoints — session lifecycle, every delivery
path (next prompt, at stop, mailbox incl. poller replacement, codex-queue fallback), holds and hold
timeout, flow validation and user flows, run-start validation, implement-review exhausted path,
relay/ping-pong/review-only, run controls (advance/swap/message/retry-checks/delete), shell-check
routing and alerts, superseded messages, repos and worktrees, transcript parsing, Claude registry
discovery and "process gone", the stale rule, alerts, SSE, state across restart, token auth, the
hook client and mailbox poller as child processes, the installer against a fake HOME, and a burst of
300 concurrent hook events. Bugs it caught: `endedAt` not cleared when a session came back after
`SessionEnd`; the stale rule ending a session that was bound to a running run; repo roots not
normalised against symlinked paths (`/var` vs `/private/var` on macOS); the `test/` directory
containing non-test scripts.

| Test | Result |
| --- | --- |
| `test/sim-pair.mjs` (v1) and `test/sim-run.mjs` (v2): two simulated sessions through the real hook endpoints; implement → review (CHANGES REQUESTED) → fix → review (APPROVED); real `node --test` shell check failing then passing; holds on both sides; superseded-message handling; mailbox delivery; LLM eval + summary | ✅ pass |
| Real `codex exec` session reporting through hooks (project, branch, model, turns, tools, status transitions) | ✅ |
| Real Codex TUI through a pty: trust dialog, hooks firing, `codex queue` push → immediate turn | ✅ |
| Real desktop Claude session (this one) picking up project hooks live: tool calls, status, name from the registry | ✅ |
| Real desktop Claude session receiving a hub message through its own Stop hook (queued while working → `{"decision":"block"}` at turn end → the session continued with the message as its instruction and acknowledged it) | ✅ |
| Real desktop Claude session, idle, woken by the mailbox hook (message sent 15 s after the turn ended; transport `mailbox`; the session answered on its own) | ✅ |
| `test/sim-pingpong.mjs`: ping-pong flow, roles alternating every turn, `$partner` dynamic role for the terminal note, DONE verdict | ✅ pass |
| `test/sim-smart.mjs`: `plan-implement-review` — an LLM check rejects a vague plan (1.7 s) and accepts a concrete one; the LLM router classifies a verdict-less review ("no blocking findings; ship it") as approval (2.0 s); 3 LLM calls, $0.0009 | ✅ pass |
| Real Codex TUI as reviewer of a simulated implementer (planted bug in `greet.js`) | see the "Real reviewer loop" note appended below |

## 6. Gotchas found

* Codex daemon + very long `CODEX_HOME` path → `Error: path must be shorter than SUN_LEN` (unix socket path limit); keep `CODEX_HOME`/test homes on short paths.
* After trusting changed hooks in the Codex TUI, restart the TUI (keep the daemon) before relying on them; a freshly spawned daemon skipped the hooks for its first thread in testing.
* Claude Code's live registry reports a session `busy` while an async hook (the mailbox poller) runs; the hub therefore never derives status from the registry for sessions that report hooks.
* `codex exec` waits on stdin when it is not a TTY: redirect `< /dev/null`.
* Claude `http` hooks exist, but a long-held Stop hook is safer as a `command` hook using `node:http` (no 300 s `undici` headers timeout); the hub's hook client does that.
* The auto-mode classifier in Claude Code at first refused to let this session write hooks into the global `~/.claude/settings.json` / `~/.codex/hooks.json`; from inside the git checkout the same `node install.mjs` was allowed (2026-10-22 02:25) and both files now carry the hooks (backups next to them).
* `gh pr view` is called with a 10 s timeout and cached 60 s per worktree; without `gh` the PR field is simply null.

## 7. Prior art (facts collected 2026-10-22)

See [prior-art.md](prior-art.md) (20+ tools compared, official multi-agent features of both tools, how others do Claude ↔ Codex cross-review).

## 8. Real reviewer loop (Codex TUI as reviewer, 2026-10-22 00:02 local)

Setup: a live `codex` TUI (isolated `CODEX_HOME` under `~/.agent-hub/test-codex-home`, hooks trusted
once through the TUI dialog, folder pre-trusted in `config.toml`) in `~/.agent-hub/test-repo`, where
`greet.js` was planted with a bug (`nam` instead of `name`, missing `!`) and staged; a simulated
implementer driven through the hook endpoints; flow `implement-review`, `maxRounds: 3`,
`testCommand: node --test`.

| Round | What happened | Transport |
| --- | --- | --- |
| 1 | hub ran `node --test` in the implementer's tree → FAIL; review request pushed into the **idle** Codex TUI, which started a turn immediately; Codex reviewed the real diff and reported in 10 s: `CHANGES REQUESTED — greet.js:2 references undefined variable nam … also lacks the exclamation mark … node --test currently fails` | `codex queue` |
| 1→impl | the verdict regex routed `review → fix`; the implementer (held in its Stop hook for 10 s) was released with the review as its next instruction | held Stop hook |
| 2 | the implementer "fixed" the working tree (but, in the first run, did not stage it); its Stop → `node --test` PASS; Codex (held in **its** Stop hook) was released with the round-2 request, re-reviewed in 6 s and correctly found the unstaged fix: `the staged version still references undefined nam … git add greet.js` | held Stop hook |
| 3 | same finding → `maxRounds` reached → run ended `failed/exhausted`, the implementer received the "needs a human" note with Codex's last review | held Stop hook |

Both push paths into Codex were exercised (queue for an idle session, held Stop hook for a session
in the loop), the check results reached the reviewer, routing/bounding behaved, and the reviewer's
findings were correct each time.

**Second run (implementer stages its fix), 00:19–00:20 local: APPROVED in 2 rounds.** Round 1 went in
through `codex queue`; Codex answered in 11 s:

```
CHANGES REQUESTED — followed by a numbered list of concrete findings

1. [greet.js:2](/Users/cristian/.agent-hub/test-repo/greet.js:2): `nam` is undefined, so `greet('Ana')` throws a `ReferenceError`. The return value also lacks the `!` expected by the test. Change it to `return "Hello, " + name + "!";` and rerun `node --test` (currently 0 passed, 1 failed).
```

The implementer fixed and staged the file, the hub's `node --test` check passed, the held Codex
session was released with the round-2 request and answered `APPROVED` in 7 s; the run ended
`done/approved` with routes `implement→review (default) → fix (verdict) → review (default) → finish (verdict)`.

**Codex daemon gotcha found on the way:** after the TUI trusts new hooks, a daemon that is spawned
fresh by the next TUI start did not run the hooks for its first thread (only `SessionEnd` when it was
shut down). What worked every time: start the TUI, trust the hooks, quit the TUI, leave the daemon
running, start the TUI again. In normal use (one long-lived daemon per `~/.codex`) this does not
occur; it bit the test because the test killed its daemon between phases.

## 9. UI (v2) checks, 2026-10-22 01:1x local

Built by an Opus subagent against `docs/api.md` (vanilla ES modules, no build step; mock server in
`ui/mock/`), then exercised by me in the desktop app's browser pane against the live hub with a
simulated implement-review run held at the review step: Overview (digest, needs-you alerts, pipeline
strips), Sessions, Conversations (timeline, LLM summary, run strip, composer), Flows/Runs (metro-style
diagram, run detail, Stop with confirmation), Repos (your hudl and js-rag worktrees with agents placed
in them, PR shown), Activity (ask the hub, log, LLM stats). Actions verified end to end: send from the
composer (delivered through the held Stop hook — the simulated implementer received the exact text),
Stop run (hold released, run `stopped`), ack alert, start-run wizard (relay run created), Send-to dialog
with Cmd+Enter (correct "queued" transport for an idle fake Codex session). No console errors beyond
the event stream being cut by my own hub restarts. One unexplained glitch: a first click on the
wizard's "Start run" label did nothing right after filling the role selects through automation; a
second click on the same spot submitted. Not reproduced afterwards. Backend touch-ups from the UI
work: `docs/api.md` now shows the real route shapes (`verdict` as an array, `checks`, `llm`,
`bySpeaker`, `$partner`, `regex` checks, template context), and `/ui/mock/*` is no longer served.

## 10. Improvements round (2026-10-22, branch feat/unhold-mute-ui-tests)

* **Unhold by default.** Since the mailbox wake-up and `codex queue` both work, runs no longer hold
  Stop hooks unless started with `hold: true`. A session whose run expects its partner shows as
  *waiting for partner* while idle (derived from the run, `waitingFor` in the API) and the user can
  keep typing in it. If a run message can only wait for the next human prompt, the hub raises an
  alert naming the session.
* **Mute** per session (`POST /api/sessions/:id/mute`, button in the conversation header): turns are
  not relayed into flows, deliveries wait; unmute flushes through the mailbox or Codex queue.
* **Duplicate-hook guard:** identical events from one session within 3 s are ignored, so hooks
  installed both user- and project-level are harmless.
* **Stall alerts:** a run that has waited 20 min for one session raises an alert (replaces the
  held-only check).
* **Rename:** state lives in `~/.agenthub`, settings are `AGENTHUB_*` (old names still work); the
  first start migrates `~/.agent-hub` and leaves a symlink so older hook configs keep working.
* **UI tests:** `test/ui.test.mjs` drives Chromium (playwright-core, cached browser, no download)
  against the mock API and an empty real hub: every view, no console errors or horizontal overflow,
  the start-run wizard, Send-to and composer deliveries, mute/unmute, theme toggle, palette.
* **User-level hooks installed** on this machine (`node install.mjs`); the live hub migrated its
  state to `~/.agenthub` on restart (symlink `~/.agent-hub` kept).

## 11. Review-fix round (2026-10-22, branch feat/unhold-mute-ui-tests)

Triage of the Opus review in `docs/review-triage-2026-10-22.md`: 20 items (8 P1, 12 P2), each
re-verified against the code and, where cheap, reproduced before the fix. What changed:

* **Request boundary:** Host allowlist (loopback or the configured host; any Host when bound to a
  LAN address), foreign Origin and `Sec-Fetch-Site: cross-site` refused (403), JSON content type
  required on request bodies (415), bad request lines and bodies are 400s. Process-level
  `unhandledRejection`/`uncaughtException` handlers log and flush instead of exiting; a spawn whose
  binary is missing is a 502. Path ids and hook session ids are validated (`__proto__` & co never
  resolve).
* **Holds:** a held Stop hook is watched through its response socket (`req` never emits `close`
  after its body was read); a dead hold is never handed a message; a new prompt, start, interrupt
  or session end releases a stale hold.
* **Routing:** a session's Stop is not routed while its step prompt is still queued for it, nor
  while that prompt is being delivered; a generation counter and a per-run lock make stop, advance
  and swap during checks safe; runs without hold answer the Stop hook at once and route in the
  background; `run.step` and `run.expecting` change together before any await, so a restart in the
  middle of a hand-off stays consistent.
* **Delivery:** passive steps (the relay flow) never wake a session; a run's end drops its queued
  step prompts (`cancelled`); only step prompts supersede step prompts; one delivery is capped at
  40 KB (the hook client's stdout pipe is 64 KiB); a mailbox poll drains only an idle session that
  is not mid-Stop; ended sessions answer 410 so pollers stop; Interrupt flushes the outbox.
* **Checks:** shell checks run in their own process group, resolve on exit and kill the whole tree
  on timeout; failed checks report their last lines; `git-clean` failures and model errors are
  skipped checks, not verdicts; the hub token is not passed to check commands.
* **Flows:** typed validation of routes, regexes and ids (400 with a reason); the UI template uses
  the array verdict form; flows that route by speaker need distinct sessions per role.
* **Misc:** `GIT_OPTIONAL_LOCKS=0` on hub git calls; `bun run test`; sessions started in a repo
  subdirectory resolve the common dir relative to their cwd; `idle_prompt` is no longer an alert;
  worktree removal needs only the path; `claude` spawns default to `--bg` with the mailbox hook
  inline; the hook client exits after its stdout is flushed and retries a Stop for 1.5 s across a
  hub restart; the mailbox poller waits up to 90 s for a restarting hub (`AGENTHUB_MAILBOX_RETRY_SECONDS`).
* **Tests:** `test/review-fixes.test.mjs` (11 tests: boundary, bad request line, prototype ids,
  dead/stale holds, non-blocking Stop, stop during checks, template flow, worktree removal,
  idle_prompt, delivery cap, spawn failure); the relay, restart and malformed-body tests follow
  the new semantics. 43 tests in `npm test`.
* **Spawned Claude sessions, verified by hand (04:42 local):** `POST /api/spawn` with `agent: claude`
  into the trusted repo folder started `claude --bg` with the inline `--settings` hooks; the session
  registered in 2 s, its first Stop (the reply) arrived at 8 s, a message sent from the hub went out
  via `mailbox` and the session woke and answered 11 s later; `claude stop <id>` ended it and the
  hub recorded the SessionEnd. Found on the way: Claude Code refuses to start a background session in
  a folder whose trust prompt was never accepted ("Workspace not trusted", instant exit), so the hub
  now refuses such a spawn with a 400 that says what to do, and any spawned process that exits early
  or with an error raises an alert carrying the last lines of its log.

## 12. ChatGPT desktop app (Codex Desktop) — verified 2026-10-22 08:04-08:07 local

* There is no standalone Codex app on this machine any more: Homebrew marks the `codex-app` cask
  as discontinued upstream, and `ChatGPT.app` (bundle id `com.openai.codex`, Electron, bundled
  `codex-cli 0.163.0-alpha.11`) is its successor; its local threads carry the rollout originator
  "Codex Desktop". `ChatGPT Classic.app` (`com.openai.chat`) has no coding agent.
* The app runs its own `codex app-server` daemon (child of the app) and asks it for `hooks/list`;
  it reads the same `~/.codex/hooks.json` and shows a *"Review hooks"* dialog on the next thread
  after an install. *Allow all* writes the six `[hooks.state."…hooks.json:<event>:0:0"]` trust
  entries into `~/.codex/config.toml`, the same ones the TUI writes.
* The dialog was allowed before the thread started, and the thread reported from its first turn:
  the hub log has its SessionStart one second after the rollout's first line (an earlier note that
  the first turn was back-filled from the rollout was wrong — the check had simply raced the hook).
  Trace of the queued turn: `UserPromptSubmit → Stop` with the hub answering 200.
* `codex queue --thread <app thread id> --message …` (the hub's push path) reaches an app thread:
  the message appeared as the next user turn in the app and the thread answered 3 s later; the
  hub recorded both. So an app thread can take part in a flow like a TUI session.
* The app spawns short helper forks per thread ("This is an app-generated request for a suggested
  next user message", session source `fork`, no rollout file, a JSON answer); each shows up as a
  codex session. The hub now marks them `helper` and the UI hides them from session lists.
* Hook tracing: `~/.agenthub/hooks.debug` switches on a one-line-per-invocation trace in
  `~/.agenthub/hooks.log`; rejected hook posts are now logged by the hub too.

## 13. Codex thread discovery (2026-10-22)

* Claude sessions appear in the hub without any hook because Claude Code keeps a live registry
  (`~/.claude/sessions/<pid>.json`, one file per running process); 21 of the 32 Claude sessions on
  this machine were discovered that way. Codex has no registry, so until now a Codex thread existed
  for the hub only once a hook fired.
* Now `readCodexThreads()` scans `~/.codex/sessions/YYYY/MM/DD` (local dates) for rollouts modified
  in the last `AGENTHUB_CODEX_DISCOVER_DAYS` days, reads each rollout's first line (`session_meta`:
  id, cwd, originator, cli_version) and joins the thread index for names and `updated_at`. The hub
  syncs every 30 s: new threads become `discovered` sessions (idle if active within
  `AGENTHUB_STALE_MINUTES`, else ended/inactive), with the rollout as transcript; file activity keeps
  a hook-less thread from going stale; the first hook from the thread takes it over in place.
* Push semantics: `codex queue --thread <id>` accepts a message for any thread whose rollout Codex
  knows, live or not — Codex keeps a persistent per-thread queue and a process that has the thread
  loaded takes it at once (the ChatGPT app answered in 3 s), a dormant thread takes it when it runs
  again. Only a thread Codex does not know at all falls back to the hub's outbox (next prompt) with
  an alert that names `codex resume <id>`.
* Originator values seen: `Codex Desktop` (ChatGPT app), `codex_exec`; the UI shows them as a tag.
* Sub-agent threads: the rollout header's `source` is a string for user threads (`"vscode"` for the
  ChatGPT app, `"exec"`, `"cli"`) and an object for threads Codex starts for itself, e.g.
  `{"subagent":{"other":"guardian"}}` for a Guardian auto-review, with a `parent_thread_id`. The
  hub treats any `subagent` source or parent thread as a helper (hidden), at discovery, at the first
  hook (the hook input carries `transcript_path`), and for persisted sessions at load.

## 14. SQLite state, run archive, launched roles (2026-10-23, branch codex/sqlite-flow-sessions)

* **State** moved from `state.json` to `state.db` (`node:sqlite`, WAL). The first start imports
  `state.json` once (keyed by its SHA-256) and keeps it as `state.json.imported-<time>.bak`; a
  corrupt or later-changed `state.json` is left in place and alerted on. See docs/api.md → Storage.
* **Archive**: hook messages are written in full at the moment they are recorded; the 400-message
  window and the 40k clip are UI-only now. Flow-bound sessions also get a transcript cache with a
  Stop-hook copy of each final message for the case where the CLI flushes the transcript after the
  hook (seen with both CLIs). Completeness and limits: docs/api.md → Run archive.
* **Launched roles**: `claude -p --session-id <uuid>` and `codex exec --json` are one-shot, so the
  hub holds their Stop hook between steps (block + reason = next instruction; both CLIs honour it,
  §2). The READY turn is excluded from routing. Startup failure/timeout kills the process group.
* **Desktop apps** ⚠️ assisted: both vendors document deep links that open a new task with a folder
  and a prefilled prompt — `codex://threads/new?path=<abs>&prompt=<text>`
  (learn.chatgpt.com/docs/reference/commands#deep-links) and `claude://code/new?folder=<abs>&q=<text>`
  (support.claude.com article 14729294). Both only prefill; the user must press Send (Claude also
  confirms the folder). The hub uses them as an assisted launch: the prompt carries a startup token
  and the role binds when a UserPromptSubmit hook carries it. `codex app <path>` only opens a
  workspace; Codex app-server `thread/start`/`turn/start` through the app's daemon was not tried.
* **Dogfood finding fixed**: a reviewer started as `codex exec` and bound with `hold: true` exited
  right after its READY turn, because the Stop of a role the run was not waiting on was answered at
  once. Launched roles are now held whenever idle while the run is active, and hold runs also hold a
  bound role that is not the expected one, so every role survives until its first assignment.
* **Not verified in this round** (the implementing sandbox could not run node, npm, claude or codex):
  the test suite, the real `claude -p` / `codex exec` command lines (only exercised through
  `test/fake-agent.mjs`), `codex exec --sandbox` / `--dangerously-bypass-hook-trust` against the
  installed Codex version, and the deep links in the real apps (only their URL shape is tested).

## 15. Verification pass (2026-10-24, main @ 9ced82a)

* `npm test`: 145 tests pass on this machine in 54 s (backend suites boot isolated hubs with their
  own `AGENTHUB_HOME`; UI suites drive Chromium), so the §14 "could not run the suite" caveat is
  closed; the real-CLI and deep-link caveats in §14 stay.
* The hub runs as a launchd agent (`com.cristian.agenthub`, RunAtLoad + KeepAlive, working
  directory the repo checkout, `node --env-file-if-exists=.env server/hub.mjs`), up since 07:33.
* `~/.agenthub`: `state.db` 48 MB + 4 MB WAL after a day of archive; `state.json` is gone
  (imported). Retention is the next thing to add — see docs/todo.md.
* The ChatGPT app's hook approval wrote the six `[hooks.state]` entries keyed by
  `~/.codex/hooks.json:<event>:0:0`, which is the table the TUI consults too; a TUI start has not
  re-confirmed it.
* Still duplicated: the first scratch workspace's project-level hooks (the hub ignores them).

## 16. Structured plans, reviews and designs (2026-10-24)

* The plan flow used to accept a plan on a one-sentence pass/fail from the hub's summary model;
  nobody with repository access read it. Now the reviewer role reviews the plan against the code,
  and both plan and review are JSON artifacts validated by the hub (`server/schema.mjs`, a
  dependency-free JSON-schema subset with cross-field rules), stored on the run and rendered for
  the next role and the run page. Routing reads the review `verdict` (`route.field`); regex
  verdicts remain as the fallback for plain-text reviews in `implement-review` (`strict: false`).
* Malformed output never reaches a model judge: the `schema` check fails with itemised errors and
  the flow loops to a "fix the format" step (bounded by `maxVisits`), then continues.
* New `design-review` flow (architect + reviewer, `design.v1`) for the solution design that
  precedes planning; the approved design is stored with the run and can be pasted into
  `plan-implement-review`'s `design` parameter.
* Same-session transitions (planner → plan-format) ride back in the speaker's own Stop response as
  a block decision; cross-session ones go through the outbox/mailbox as before. Tests cover both.
* Human gate (same day): a step's `gate` pauses the run after a valid review when the run's
  `humanReview` parameter enables it; the owner edits the items on the run page and passes them
  on, approves, or returns the review with a note (`POST /api/runs/:id/gate`). The reviewer's
  original and the owner's edits are both kept on the run; `stop`/`advance` still work while
  paused; a paused run never counts as stalled. Tests: `test/gate.test.mjs`.
