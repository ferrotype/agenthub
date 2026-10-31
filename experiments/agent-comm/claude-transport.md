# Claude transport spike — 2026-10-28

**Experimental evidence, not an accepted architecture or production guarantee.**
This is a bounded transport comparison for
[`agent-comm-claude-proposal.md`](../../docs/agent-comm-claude-proposal.md).
It does not prove the proposal's end-to-end delegation or restart criteria.

## Versions and setup

- Installed Claude Code: **2.1.311** (explicit executable for both adapters).
- Direct `@anthropic-ai/claude-agent-sdk`: **0.3.312**.
- `@agentclientprotocol/claude-agent-acp`: **0.98.0**, with its own SDK **0.3.310**.
- ACP protocol **v1**, including its advertised `_session/steering` extension.
- Requested model `opus`; main inference resolved to `claude-opus-5-5`.
- Separate temporary `CLAUDE_CONFIG_DIR`, workspace, `AGENTHUB_HOME`, dependencies,
  and npm cache. No live hub, user configuration edits, or native child control.
- Built-in tools removed, `dontAsk`, only harmless scope fixtures preapproved,
  `strictMcpConfig: true`, bounded turns and budgets. No permission bypass.

## Measured capabilities

| Contract row | Direct SDK | ACP v1 |
|---|---|---|
| Stream events | Pass: partial content events | Pass: `agent_message_chunk` events |
| Interrupt running turn | Pass: interrupt receipt, terminal `error_during_execution` | Pass: `session/cancel`, terminal `cancelled` |
| Inject during running work | Pass: after first streamed delta, `priority: now` peer message was consumed | Pass: `_session/steering` returned `injected`; output contained the new marker |
| Wake idle session with result | Pass: streaming input produced the result marker | Pass: `session/prompt` produced the result marker |
| Scope MCP per worker | Pass: distinct A/B tool sets and actual fixture calls; no extra servers under strict configuration | Pass: separate A/B MCP configurations and actual fixture calls |
| Hide managed worker | **Fail** with `CLAUDE_CODE_CHILD_SESSION=1` | **Fail** with the same environment flag |

The direct injection used `origin: { kind: 'peer', from: 'agenthub-fixture',
fromMode: 'prompting' }` as well as `priority: 'now'`. The marker was emitted by the
model after injection, rather than inferred from an acceptance response. This
priority can interrupt the current generation and run another inference cycle
inside the same session. It is not evidence of Codex-style same-turn semantics.

ACP steering uses prompt-shaped input. Its successful delivery does not establish
an authenticated cross-agent sender identity or prove that arbitrary peer text
cannot escalate authority. That remains the hub's responsibility.

For visibility, a separate SDK worker completed a small prompt and remained alive
on streaming input. Its current session ID appeared in all three checks:

- `claude agents --json`;
- `claude agents --json --all`;
- SDK `listSessions({dir: workspace})`.

The ACP workers also appeared in ACP `session/list` and CLI `agents --json --all`
after inference. These checks used isolated configuration directories. Desktop
visibility and native subagent visibility were not tested. The proposal's child
environment flag is therefore not sufficient for the tested managed sessions.

## Other findings

- An expired access token passed only through `CLAUDE_CODE_OAUTH_TOKEN` produced
  HTTP 401. A private copy of the full existing credential in the isolated
  configuration directory allowed the runtime to refresh normally. The original
  keychain credential retained its old expiry. Temporary credentials were removed.
- The SDK emitted `result.subtype: success` for that authentication failure.
  Consumers must inspect error-bearing assistant and result content; a successful
  transport or result subtype alone does not prove successful inference.
- `settingSources: []` did not exclude account-connected MCP servers.
  `strictMcpConfig: true` reduced the measured server set to the supplied fixture.
  No account connector was called by the experiment.
- ACP logged an `EMFILE` settings-watcher warning. The five measured operations
  completed, but this warning should not be ignored in a longer-running spike.
- The initial visibility assertion mistakenly selected a prior session ID from
  the accumulated inventory. It was corrected and rerun using the current init
  ID; the independent default-listing probe confirms the failure above.

## Reproduction and retained evidence

Files retained as experiment evidence:

- [`claude-transport.mjs`](claude-transport.mjs): explicit live probe, not part of
  the normal test suite.
- [`claude-transport-mcp.mjs`](claude-transport-mcp.mjs): harmless scoped tool fixture.
- [`claude-transport-results.json`](claude-transport-results.json): compact outcomes.
- [`claude-transport-inventory.json`](claude-transport-inventory.json): cleanup record.

The probe accepts an explicit task directory under `/private/tmp/agenthub-agent-comm-*`
and a mode (`direct`, `acp`, `visibility`, or `all`). Prepare its `inventory.json`
with empty `processes`, `sessions`, and `paths` arrays. Install pinned packages into
that directory's `deps`, with its own npm cache:

```sh
npm install --prefix "$TASK_DIR/deps" --cache "$TASK_DIR/npm-cache" \
  --no-audit --no-fund \
  @anthropic-ai/claude-agent-sdk@0.3.312 \
  @agentclientprotocol/claude-agent-acp@0.98.0
node experiments/agent-comm/claude-transport.mjs "$TASK_DIR" all
node experiments/agent-comm/claude-transport.mjs "$TASK_DIR" visibility
```

The authentication helper is macOS-specific: it reads the existing Claude keychain
credential without printing it, then copies it into task-local configuration.
`CLAUDE_SPIKE_CREDENTIAL_FILE` can instead name a private prepared credential copy.
Do not commit that copy or raw session logs. Cleanup must stop only recorded
process groups and remove only the recorded task directory. Retained repository
evidence can be removed by deleting the `claude-transport*` files in this directory.

## Sources

- [Claude streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)
- [Claude custom tools](https://code.claude.com/docs/en/agent-sdk/custom-tools)
- [Claude ACP repository](https://github.com/agentclientprotocol/claude-agent-acp)
- Installed SDK 0.3.312 `sdk.d.ts`: `Query.interrupt`, `SDKUserMessage`,
  `SDKMessageOrigin`, `strictMcpConfig`, and `spawnClaudeCodeProcess`.
- Installed ACP 0.98.0 `dist/acp-agent.js`: `_session/steering` implementation;
  `dist/v2/initialize.js` excludes steering from the experimental v2 surface.
