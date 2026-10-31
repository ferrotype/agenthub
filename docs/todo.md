# To do

Open items, most useful first. Checked against main @ 9ced82a on 2026-10-24; the review
round and its follow-ups are in `review-triage-2026-10-22.md`, the history in `findings.md`.

## Coordination implementation plan

The [implementation plan](implementation-plan-artifacts-review-usage.md) covers
MCP installation and artifact handoffs, saved review evidence and diff navigation,
run/session/role token accounting, current versus historical check actions, and
automatically generated, editable run titles.
It is a proposed design with delivery slices and acceptance criteria, not a list
of shipped features.

## Cross-runtime delegation (after milestone one)

Draft exploration: [Claude CLI plus Remote Control launcher](agent-comm-astra-remote-control-draft-todo.md)
could let AgentHub create GUI-accessible sessions without manual chat creation.
This needs a separate launcher and real lifecycle tests; it is not implemented.

What [the agent-comm plan](agent-comm-implementation-plan-milestone-one.md) leaves open, each
discussed in section 4 of [the proposal](agent-comm-claude-proposal.md):

The [follow-up slices](agent-comm-astra-follow-up-slices-2026-10-29.md) add a
read-only headless grant audit, explicit external-process uncertainty and
bounded Codex naming retries. Their static checks do not verify effective
runtime permissions.

- **Native children stay observe-only.** `SubagentStart`/`SubagentStop` are recorded as events;
  enrolling a native child, a scoped credential through `additionalContext`, and cancellation
  across native and hub-managed descendants are untested.
- **Persistent transports.** The App Server, the Agent SDK and the ACP adapters add interrupt,
  mid-turn injection and a peer provenance for results; choose one only after a reconnect test
  (can a client reattach to a running session after the hub process restarts?).
- **Isolation.** A worker under the same OS account can read another agent's private
  configuration; the per-attempt credential bounds the damage, nothing prevents the read.
- **Auth lifetime.** A resume needs valid runtime credentials and intact history; an expired
  OAuth token stops every resume, and the hub only reports the log tail.
- **Depth.** Multiple concurrent workers per coordinator are supported. Each worker has one
  assignment and cannot spawn workers; a deeper tree is a separate capability.
- **Stronger process identity.** External observations now distinguish live/dead/unknown and
  retain conflicting processes. PID-less restart ambiguity requires stopping and freshly
  enrolling the session. Process birth/UID/group identity remains unimplemented; runtime-name
  checks and observed PIDs are not a complete ownership proof.
- **Codex label failures.** Naming now makes at most three attempts per session, including after a hub
  restart. Exhausted failures remain visible in `codexLabel`; there is no owner retry control.
- **A UI view.** Workers show up in the sessions list by label and in `GET /api/state` `agents`;
  there is no Agents page yet.

## Keep the hub healthy

- **Archive retention.** `state.db` keeps every message of every session for ever (48 MB after one
  day on this machine, most of it Codex sub-agent and helper threads that are hidden anyway). Add a
  retention policy: drop hidden helper sessions after a few days, keep ended sessions' archive for
  a configurable period, `VACUUM` on a schedule. Report sizes in `/api/state`.
- **Hook trace rotation.** `~/.agenthub/hooks.log` grows without bound while `hooks.debug` exists;
  cap it (truncate at a few MB, or rotate once).

## Codex integration

- **Liveness of discovered threads.** A thread the ChatGPT app still has open and a dormant one look
  the same (file age); the hub ends silent ones after `AGENTHUB_STALE_MINUTES`. Ask the app's
  daemon which threads are loaded, or use the queue acknowledgement as a signal.
- **Hold with an app thread.** Holds are proven with the TUI, `codex exec` and Claude; an app thread
  whose Stop hook is held for minutes has not been tried.
- **Terminal TUI after trust.** The trust entries the app wrote should cover the TUI (same table);
  confirm once with a real `codex` start, then drop the "Hooks need review" sentence from the README
  if it no longer appears.

## Flows

- **Posting a review to GitHub.** `implement-review`'s `postToGithub` was never exercised against a
  real pull request.
- **Launched roles against real CLIs.** Findings §14 lists what its round could not run: the real
  `claude -p --session-id` / `codex exec --json` command lines, `codex exec --sandbox` and
  `--dangerously-bypass-hook-trust` on the installed version, and the desktop deep links in the real
  apps. The suite passes (145), but those paths are covered by `test/fake-agent.mjs` only.

## Security

- **LAN binding without a token.** When `AGENTHUB_HOST` is not loopback the Host/Origin checks relax
  and nothing requires `AGENTHUB_TOKEN`. Either refuse to bind beyond loopback without a token or
  make the README say so in the configuration table.
- **Spawn folder trust in the UI.** The hub refuses a `claude --bg` spawn into a folder whose trust
  prompt was never accepted (400 with instructions); the dialog could list the folders Claude
  already trusts, or default to the launched-role path which needs no trust.

## Outside the project

- CodexBar on this machine is at 0.42.1; 0.79.0 is available (`brew upgrade --cask codexbar`).
