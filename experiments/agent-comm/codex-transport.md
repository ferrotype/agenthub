# Codex transport spike, 2026-10-28

Experimental evidence for `docs/agent-comm-claude-proposal.md`, not an architecture
decision or production adapter. The tested model was `gpt-6-astra`; installed
Codex was `0.163.0`; the pinned ACP adapter was `2.3.0`, speaking ACP v1 and using
that same installed Codex binary.

| Contract row | Direct App Server | Codex ACP |
|---|---|---|
| Stream events | Passed: streamed assistant deltas | Passed: `session/update` chunks |
| Interrupt a turn | Passed: `turn/interrupt` ended with `interrupted` | Passed: `session/cancel` ended with `cancelled` |
| Inject into a running turn | Passed: `turn/start.toolOutput`, accepted into the same active turn; marker echoed | Passed: `_session/steering` returned `injected`; marker echoed |
| Wake an idle session with a result | Passed: `turn/start.toolOutput` produced a new response | Passed: `session/prompt` produced a new response |
| Scope MCP per worker | Passed: different registries, correct markers, wrong-scope call rejected | Passed: separate configured servers returned each worker's marker |

The direct injection was sent after the first output delta. The model finished its
current numbered response, then echoed the peer result before that turn completed.
This proves delivery during a running turn and subsequent consumption, not
instantaneous interruption of an in-progress model response.

ACP steering is an extension, not baseline ACP. It and idle `session/prompt` carry
prompt-shaped input. Direct App Server's `toolOutput` provides a different input
provenance that is useful for peer results. Neither transport by itself supplies
AgentHub's sender identity, authorization, durable mailbox, or restart semantics.

## Visibility and scope limits

- Direct `thread/start` with `ephemeral: true` produced threads absent from
  `thread/list`. This listing check was before inference. Ephemeral persistence
  loss follows the documented contract; process-loss recovery was not tested.
- Default ACP sessions were absent before the first prompt but **present after
  inference** in `session/list`. Do not mistake an initially empty listing for a
  hidden-worker guarantee.
- Direct scope checks used `mcpServerStatus/list` and `mcpServer/tool/call`. They
  prove runtime connection separation, not resistance to a model attempting to
  access another worker's credential.
- ACP scope checks exercised actual model tool calls. No adversarial cross-scope
  request was attempted through ACP.
- No native children were spawned or controlled. No unrelated desktop session,
  live hub, user configuration, or team/state file was modified.

## Fixture adjustments

The first inference fixture asked the model to call a delayed MCP tool. It ended
without invoking that tool, so the result was inconclusive. Streaming tests were
changed to inject or interrupt after a streamed delta instead of relying on tool
selection.

ACP's MCP permission request contained an opaque tool-call ID, kind, and status.
The name/input was in earlier `session/update` events. Initially the conservative
client cancelled the request because it could not identify the tool. Correlating
those earlier events allowed approval of only the known harmless `probe.scope_a`
and `probe.scope_b` fixtures. Arbitrary commands and permission requests remained
unapproved. A real adapter needs this correlation; blindly approving opaque
requests would invalidate the experiment's boundary.

## Reproduction

Create a dedicated task directory matching
`/private/tmp/agenthub-agent-comm-<identifier>/codex-transport`, with an
`inventory.json` containing `paths`, `processes`, and `sessionIds` arrays. Install
the exact adapter into that directory, with a task-local npm cache:

```sh
npm --cache "$TASK_ROOT/npm-cache" install --prefix "$TASK_ROOT/deps" \
  --no-audit --no-fund --ignore-scripts @agentclientprotocol/codex-acp@2.3.0
node experiments/agent-comm/codex-transport.mjs "$TASK_ROOT" direct
node experiments/agent-comm/codex-transport.mjs "$TASK_ROOT" acp
```

`TASK_ROOT` denotes the dedicated `codex-transport` directory, not a user home.
The script copies existing Codex file-based authentication into a private isolated
runtime home, uses read-only sandboxing, and removes the auth copy in `finally`.
It does not log auth contents. A different Codex executable can be supplied through
`AGENTHUB_SPIKE_CODEX_PATH`. Missing access to Astra is a failed probe, not grounds
for silently substituting another model.

`--scope-only` repeats only scoped MCP/listing checks and preserves the preceding
full probe in the temporary result. Process groups and session IDs are recorded
in the task inventory. Dependencies, runtime state, and logs are disposable; stop
recorded groups and remove only that task directory after extracting evidence.

## Evidence and cleanup

`codex-transport-results.json` retains compact assertions, sentinel markers,
session IDs, and limitations. `codex-transport-inventory.json` retains the scoped
process/artifact inventory and cleanup verification. These files and the probe
scripts remain as reproducible research evidence; remove the files with the
`codex-transport` prefix when this experiment is retired.

All seven recorded process groups were verified absent with signal 0 (`ESRCH`).
`ps` was unavailable inside the sandbox, so no claim is made from a process-list
scan. Task-owned auth copies, runtime homes, dependencies, npm cache, schemas,
workspace, and raw logs were removed after extracting compact results. Only the
temporary inventory remained for the parent experiment's final cleanup. No
records were merely archived and described as deleted.

Sources: [App Server documentation](https://learn.chatgpt.com/docs/app-server),
[Codex ACP source](https://github.com/agentclientprotocol/codex-acp), and the JSON
schema generated from the installed Codex binary. No hub restart, duplicate-spawn,
or end-to-end cross-runtime assertion is established by this transport-only probe.
