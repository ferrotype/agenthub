# Draft TODO: Claude Remote Control launcher

2026-10-31. Exploration backlog, not an approved implementation plan or a shipped
capability. No launcher or user setting changes are authorized by this document.

## Intended outcome

Let AgentHub start a local Claude CLI session that the user can view and control
in Claude's GUI, without manually creating a GUI chat and pasting its startup
prompt. Investigate this for flow roles and delegated workers. Keep the existing
AgentHub enrollment, messaging, result and acknowledgement protocol.

Remote Control exposes the local CLI session; it does not create a native Desktop
session. The old `Calc.py teammate probe` appeared under **agenthub Remote Control**.
Current local settings enable automatic Remote Control, which likely explains
that appearance. This observation is not an acceptance test for a hub launcher.

## Work to investigate

- [ ] Prove a supported CLI startup path can create a GUI-accessible session and
  submit its initial task without manual GUI input. Record how its local session
  ID maps to the remote entry and whether a supported URL can open it.
- [ ] Design a separate launch mode alongside the existing `claude -p` worker and
  assisted native GUI modes. Remote Control uses an interactive session; current
  workers use print-mode `stream-json` without a terminal. Establish the required
  terminal/I/O handling rather than adding a flag to the existing command.
- [ ] Verify installed hooks, MCP availability, caller-bound enrollment and
  runtime permissions in that launch mode. Keep ordinary user settings intact;
  do not rely solely on automatic Remote Control being enabled globally.
- [ ] Check Remote Control account/authentication eligibility before launch and
  report unsupported configurations clearly, including API-key-only or gateway
  setups. Do not assume every Claude CLI configuration supports this mode.
- [ ] Specify process ownership, liveness, cancellation and recovery. If evaluating
  `--bg`, account for Claude's supervisor owning restarts and its incompatibility
  with `-p`; do not let it compete with AgentHub recovery.
- [ ] Decide how to enforce or explicitly report budget limits. The existing
  `--max-budget-usd` mechanism is print-only and cannot silently be carried over.
- [ ] Test visibility and control from the GUI, disconnect/reconnect, hub restart,
  CLI exit, cancellation and independent concurrent sessions. Verify the remote
  entry remains usable after supported resume/restart paths, with no duplicate
  processes, correct session identity, and explicit result acknowledgement.
- [ ] Define human takeover during a hub task: GUI input and permission decisions
  reach the same CLI process, while hub ownership, cancellation and recovery remain
  coherent. Native Claude subagents are not promised individual GUI entries.
- [ ] Record limitations and a scoped cleanup inventory. Archive test chats and
  stop owned processes; distinguish retained remote history from a live session.

Acceptance requires a real hub-created session visible and controllable in the
GUI without manually creating a chat, plus verified lifecycle and result handling.
Existing unattended CLI launch behavior must continue to work. Do not promote
this draft into the default launch path before those checks pass.

## Observed local setup

`Calc.py teammate probe` appears in Claude Desktop's **agenthub Remote Control**
group. Its visible prompt matches the October 27 interactive CLI teammate probe
recorded in the earlier research. Those CLI launches used neither `-p` nor an
explicit Remote Control flag. This machine currently has
`remoteControlAtStartup: true` in Claude settings and
`preferences.ccRemoteControlDefaultEnabled: true` in Desktop configuration.
Automatic Remote Control is therefore the likely explanation; the historical
setting value was not independently recovered, and the removed probe transcripts
prevent an exact local-UUID-to-remote-ID match.

Remote Control lets the GUI operate a session running on the local machine. It
does not turn that process into a native Desktop-created session. A remote history
entry can remain after the CLI is gone, explaining the probe's disconnected state.
See Anthropic's [Remote Control settings](https://code.claude.com/docs/en/remote-control#enable-remote-control-for-all-sessions)
and [Desktop visibility controls](https://code.claude.com/docs/en/desktop#control-which-sessions-appear-on-your-other-devices).

References: [Remote Control](https://code.claude.com/docs/en/remote-control),
[CLI reference](https://code.claude.com/docs/en/cli-reference),
[background supervisor](https://code.claude.com/docs/en/agent-view#the-supervisor-process).
