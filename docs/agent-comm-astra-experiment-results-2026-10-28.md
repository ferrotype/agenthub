# Agent communication: first experiment results

**Status: non-authoritative experimental evidence, 2026-10-28.** This records the
first bounded experiments requested against
[the Claude proposal](agent-comm-claude-proposal.md). It is not an accepted
architecture decision or a claim that production AgentHub now supports these
features. All state and live agents belonged to dedicated temporary directories;
the production hub and user configuration were not modified.

**Follow-up:** the user subsequently requested CLI resume recovery with explicit
acknowledgement and changed the visibility criterion to labelled, visible workers.
That separate experiment is recorded in
[the Astra resume notes](agent-comm-astra-resume-results-2026-10-28.md).
The failures below describe the original held-Stop fixture.

## Outcome

Cross-runtime delegation worked in both directions through an experimental MCP
interface. The proposal's complete first-experiment criteria were **not met**:
restart delivery failed, and the proposed worker-hiding assumption did not hold.

| Proposal criterion | Codex coordinator → Claude worker | Claude coordinator → Codex worker |
|---|---|---|
| Spawn through a hub tool | Passed | Passed |
| Result reaches coordinator without human input | Passed through a held Stop hook; fully idle delivery not established by this CLI fixture | Passed through a held Stop hook; fully idle delivery not established by this CLI fixture |
| One message each way before task completion | Passed, with qualifications below | Passed, with qualifications below |
| Hub restart during worker execution still delivers result | **Failed:** result persisted, coordinator did not consume it | **Failed:** result persisted, coordinator did not consume it |
| Retried spawn creates no second worker | Passed for the tested reservation, including retry after restart | Passed for the tested reservation, including retry after restart |
| Worker hidden from listings | **Failed:** visible in plain `claude agents --json` despite child-session flag | Hidden from the default interactive list, but **visible** with explicit `sourceKinds: ["exec"]` |

The successful baseline result receipts included a fresh random proof marker
generated only at completion. The coordinator recorded the exact injected result,
rather than merely accepting a transport acknowledgement or repeating a marker
that was already in its initial prompt.

## Scope and fixture

The experiment used a disposable service, not the production AgentHub HTTP
server. It imports the existing
[`launchCommand` and `startProcess`](../server/launch.mjs) helpers and uses the
existing [hook client](../hooks/hook-client.mjs). Around those components it adds
an experimental registry, per-agent MCP credentials and tools, spawn reservation,
inbox, explicit task completion, and result routing.

The tested scenarios requested:

- Codex `gpt-6-astra` coordinator → Claude `opus` worker;
- Claude `fable` coordinator → Codex `gpt-6-astra` worker.

Installed CLI versions were **Codex 0.163.0** and **Claude Code 2.1.311**. These are
the installed versions measured, not claims about the latest published releases.
No implementation benchmark or model-quality comparison was attempted.

Four cases were run, then repeated after strengthening receipt verification and
correcting the listing query: two directions, each with and without restart.
The first run is retained under `previousRun` in the evidence; the top-level cases
contain the corrected assertions.

The worker first sends a PEER marker, then waits at a controlled MCP checkpoint.
The coordinator sends a HELLO marker, consumes the peer marker, and parks in a
held Stop hook. The controller can then restart the service before releasing the
worker. The worker reads its inbox and publishes a result containing the HELLO
marker; the service adds the fresh proof marker and routes the result.

This is a communication experiment with deterministic timing barriers. It is not
a realistic code implementation workload, and it does not exercise native child
agents.

### Important qualifications

- A held Stop hook is still part of an unfinished runtime operation. The baseline
  proves continuation through that hook, not wake-up of a fully completed idle
  CLI session.
- The worker reads its inbox explicitly before completing. The coordinator gets
  peer messages through the Stop boundary. This proves communication during the
  assignment, not asynchronous push into active model inference on the CLI path.
- Spawn retries returned one existing reservation. The crash window between OS
  process creation and persisting its PID was not exercised.
- The injected restart was a controlled service shutdown/restart while workers
  were at the checkpoint. It was not an exhaustive crash-recovery test.
- The service binds cooperative actors to credentials; filesystem isolation
  against a hostile worker was not tested.

## What failed on restart

Both workers reconnected to the checkpoint after the service restarted and went
on to publish their results. Each result and the corresponding pending inbox
entry survived. Neither coordinator recorded a result receipt.

The missing mechanism is **coordinator connection recovery and continuation**.
Persistence alone did not recreate the held HTTP connection or resume the runtime
that had been waiting on it. The prototype has no reconciliation service for that.

Source inspection provides a likely transport explanation: the existing hook
client retries a Stop request on `ECONNREFUSED`, but not on an established socket
being reset. Closing the service while a Stop response is held can cause the hook
to return without a blocking decision, allowing the coordinator CLI to finish.
The socket error and exact process-exit sequence were not retained as a separate
measured assertion, so this mechanism is an inference from the implementation,
not a captured trace proving a particular errno.

Adding a reconnect retry may help a brief restart, but does not by itself provide
durable completion delivery, process ownership reconciliation, or recovery when
the runtime has already exited. The transport probes below demonstrate available
continuation APIs while their client connection is alive; they do not establish
that those connections survive a hub restart.

## Parallel transport spike

Each transport was checked against the same five-row contract, using harmless
sentinel prompts and scoped MCP fixtures. A consumed marker, rather than merely a
successful request, was required for injection and idle continuation.

| Capability | Codex App Server | Codex ACP v1 | Claude Agent SDK | Claude ACP v1 |
|---|---|---|---|---|
| Stream incremental events | Pass | Pass | Pass | Pass |
| Interrupt active work | Pass | Pass | Pass | Pass |
| Inject during active work | Pass | Pass | Pass | Pass |
| Wake idle session with a result | Pass | Pass | Pass | Pass |
| Scope MCP tools per worker | Pass | Pass | Pass | Pass |

Versions:

- Codex App Server **0.163.0**, model `gpt-6-astra`.
- `@agentclientprotocol/codex-acp` **2.3.0**, using that installed Codex binary.
- Direct `@anthropic-ai/claude-agent-sdk` **0.3.312**.
- `@agentclientprotocol/claude-agent-acp` **0.98.0**, with SDK **0.3.310**.
- Both Claude paths used installed CLI **2.1.311**; `opus` resolved to
  `claude-opus-5-5` in the transport runs.

The passes do not imply identical semantics:

- Codex direct injection used `turn/start.toolOutput` during an active turn; the
  marker was consumed in that same turn. It provides a tool-output input form.
- Claude direct injection used `priority: "now"` and
  `origin: { kind: "peer", from: "agenthub-fixture", fromMode: "prompting" }`.
  This can interrupt a generation and start another inference cycle within the
  same session.
- Both ACP adapters supported the `_session/steering` extension in v1. The
  proposal's uncertainty about Codex steering is resolved for the tested version.
  These calls and ACP idle prompts carry prompt-shaped input; they do not supply
  AgentHub's authority or sender verification.
- Per-worker tool configuration worked. This is not proof that a worker cannot
  obtain another actor's credential through the filesystem or another tool.

Detailed evidence and reproduction:
[Codex transport report](../experiments/agent-comm/codex-transport.md) and
[Claude transport report](../experiments/agent-comm/claude-transport.md).

## Visibility findings

`CLAUDE_CODE_CHILD_SESSION=1` did not hide the tested managed sessions. The CLI
worker appeared in the default `claude agents --json` while running. Separate SDK
checks also found current workers in default and `--all` CLI listings and SDK
session history. ACP workers appeared in ACP and CLI listings.

Codex's default `thread/list` includes interactive sources and excludes `exec`.
The first query therefore gave a misleading apparent hiding result. Repeating
with `sourceKinds: ["exec"]` and no working-directory filter found the worker
during execution and after result publication, with `ephemeral: false`.

Direct ephemeral Codex threads were absent from the direct transport probe's
listing before inference, but that setting sacrifices persistence. It was not
tested here as a solution to restart recovery, nor as an after-inference hiding
guarantee. Default ACP Codex sessions became visible after inference.

An exited Claude process disappearing from a live-agent listing is not evidence
that its session history was hidden. Desktop presentation, resume pickers, native
subagent panels, and all possible history surfaces remain untested.

The design needs an explicit distinction between discoverability, normal user
list presentation, and retained history. A worker classification or filter may
meet the UX requirement without claiming the runtime session is undiscoverable.

## Other integration findings

- For Claude SDK, `settingSources: []` alone did not exclude account-connected
  MCP servers. `strictMcpConfig: true` restricted the observed configuration to
  the test fixture. No account connector was called.
- An expired Claude access token produced an authentication error despite an SDK
  `result.subtype` of `success`. Error-bearing output needs inspection; a success
  subtype is not enough to classify task success.
- Codex ACP MCP permission requests identified the tool call through an opaque
  ID. Correlating that ID with prior tool events was necessary to approve only
  the known harmless fixture.
- Claude ACP logged an `EMFILE` settings-watcher warning while the measured
  operations completed. Longer-duration stability is not established.

## Implications to consider before a production plan

These are proposed next steps supported by the experiment, not accepted decisions:

1. Keep direct hub tools as the first cross-runtime interface. The live runs did
   not require native proxy agents.
2. Prioritize a durable outbox plus coordinator reattachment/resume. Persistent
   runtime APIs have the required live primitives, but recovery still needs an
   owner and reconciliation policy.
3. Keep delivery and consumption separate. The prototype currently records
   injection before it knows the HTTP response reached the runtime; a robust
   service needs acknowledgements and replay rules.
4. Keep agent, runtime session, task, and attempt identities distinct. Existing
   production role identity remains unchanged by these experiments.
5. Define the visibility requirement precisely. The tested environment flag is
   insufficient, and a default source filter is not universal hiding.
6. Continue evaluating ACP with explicit capability negotiation. It already
   covers the five tested rows; the remaining decisions concern provenance,
   persistence, reconnect behaviour, and version-specific extensions.

Native child enrollment, observation hooks, mixed-subtree cancellation, arbitrary
task payloads, process-spawn crash windows, and adversarial authority checks were
not validated in this first pass. They remain open rather than implicitly passed.

## Artifacts, verification, and cleanup

Reusable probes, the written capability contract, compact results, and per-part
inventories are under [`experiments/agent-comm`](../experiments/agent-comm/README.md).
The main delegation evidence is
[`fabric-results.json`](../experiments/agent-comm/fabric-results.json).

Verification consisted of live sentinel calls, observed tool invocations and
receipts, bounded lifecycle operations, source review, and JavaScript syntax
checks. The normal production test suite was not run: production implementation
files and dependency manifests were not changed.

The dedicated task root was
`/private/tmp/agenthub-agent-comm-20261028.z4NOTq`. Owned process groups were checked
for absence, and private credentials, runtime state, dependency downloads,
workspaces, and raw logs were removed. The final aggregate inventory records
cleanup completion and the intentionally retained repository evidence. No live
hub records were created, and no soft deletion is represented as complete removal.

The retained experiment files exist for reproduction and research history. They
can be removed as a unit by deleting `experiments/agent-comm` and this report when
the experiment is retired; the proposal and earlier research notes are separate.
