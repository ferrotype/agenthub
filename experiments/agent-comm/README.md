# Agent communication experiments

**Experimental, not a production adapter or accepted design.** These probes test
the questions in [the Claude proposal](../../docs/agent-comm-claude-proposal.md).
They require live model access, consume inference quota, and are deliberately
excluded from the normal test suite.

The consolidated findings are in
[the dated research report](../../docs/agent-comm-astra-experiment-results-2026-10-28.md).
The follow-up is recorded separately in
[the resume experiment notes](../../docs/agent-comm-astra-resume-results-2026-10-28.md).

## Production implementation acceptance

`milestone-one-probe.mjs` exercises this checkout's actual hub and MCP bridge,
with real Codex and Claude models. Its fixture only controls timing and checks
remembered context. It does not send agent API calls on the models' behalf.
See the [implementation review and acceptance notes](../../docs/agent-comm-astra-milestone-one-results-2026-10-29.md)
for results and limits; the prototype results below are separate evidence.

```sh
TASK_ROOT=$(mktemp -d /private/tmp/agenthub-milestone-one-XXXXXXXX)
node experiments/agent-comm/milestone-one-probe.mjs "$TASK_ROOT"
```

This macOS probe requires installed authenticated CLIs and consumes live model
quota. It uses private runtime configuration, explicitly permits only its two
configured local MCP servers for headless tool calls, and does not edit global
settings. An optional third argument selects `codex` or `claude` as coordinator;
the default runs both directions. An optional fourth argument selects an evidence
filename prefix (for example `extended-testing-live`), keeping a new campaign
separate from earlier results. A fifth argument, `--manual-continuation`, also
continues each recovered coordinator using the real CLI and private user-level
hooks, without a launch ID or inline hook configuration. It verifies that the
hook identifies the running CLI, fresh credentials replace the old ones, the
original context survives, and reconciliation leaves the manual process alone.
This uses `claude -p --resume` / `codex exec resume`; interactive TUI attachment
is not exercised. For example:

```sh
TASK_ROOT=$(mktemp -d /private/tmp/agenthub-milestone-one-XXXXXXXX)
node experiments/agent-comm/milestone-one-probe.mjs "$TASK_ROOT" codex,claude manual-continuation-live --manual-continuation
```

The probe retains compact results and a
sanitized inventory, including failed trials, and removes its task root only
after owned process groups are verified absent. If cleanup cannot be confirmed,
the inventory reports the retained root and scoped cleanup procedure.

The subsequent [unattended setup and recovery slices](../../docs/agent-comm-astra-follow-up-slices-2026-10-29.md)
were checked with disposable fake-runtime tests, without additional live
inference. `follow-up-slices-review-checks.json` records those results and source
hashes; `follow-up-slices-inventory.json` records their completed scoped cleanup.

The later [extended testing campaign](../../docs/agent-comm-astra-extended-testing-2026-10-29.md)
adds generated policy cases, delivery-state traces, persistence fault injection,
process stress, the full repository suite and a fresh two-direction live run.
Its evidence uses the `extended-testing` prefix.

## Written capability contract

The parallel transport probes compare native APIs with pinned ACP adapters:

| Row | Required evidence |
|---|---|
| Stream events | Model output arrives as incremental events |
| Interrupt | A request made during active output produces a terminal cancellation/interruption outcome |
| Inject during active work | Injection happens after output begins; later model output contains a new marker |
| Wake idle | After prior work finishes, input causes a new response containing the result marker without a human prompt |
| Per-worker MCP scopes | Distinct worker configurations expose and execute the intended harmless fixtures |

These rows do not assume identical turn semantics, sender provenance, or restart
behaviour across transports. A successful request alone is insufficient evidence
of model consumption.

See [Codex transport details](codex-transport.md) and
[Claude transport details](claude-transport.md) for versions, reproduction,
limitations, and evidence.

## CLI fabric probe

`fabric-server.mjs` is a small disposable coordination service. It imports the
existing production `launchCommand`/`startProcess` helpers and uses the existing
hook client. It adds an experimental identity registry, direct MCP tools,
idempotent worker reservation, inbox, completion routing, and a controllable test
barrier. It does not start the production AgentHub server or modify production
identity, flows, database schemas, hooks, or client installation.

`fabric-mcp.mjs` binds each cooperative runtime to a private credential and its
role-specific tool set. The fixture allows one opposite-runtime worker per
coordinator. Workers cannot spawn more workers or message unrelated identities.
This is not a hostile-worker filesystem isolation test.

`fabric-probe.mjs` runs two directions, each with and without a server restart:

1. A Codex Astra coordinator delegates to a Claude Opus worker; the reverse uses
   a Claude Fable coordinator and a Codex Astra worker.
2. The coordinator repeats the same spawn request, sends a HELLO marker, and ends
   its response. Its Stop hook remains held by the experimental service.
3. The worker sends a PEER marker and reaches a checkpoint. The coordinator must
   record the peer marker before the checkpoint is released.
4. The restart variants stop and restart the experimental service at this point,
   leaving the runtime processes alive and retrying the persisted spawn request.
5. The worker reads its inbox and publishes a result. The service adds a fresh
   random proof marker. A successful coordinator receipt must include the exact
   injected result, including this marker.

The checkpoint controls timing; it does not simulate useful implementation work.
The baseline proves held-Stop continuation, not a fully completed idle turn. The
worker explicitly reads its inbox during the assignment; this is not evidence
that the CLI path pushes messages into active inference.

To run on macOS with the installed authenticated CLIs:

```sh
TASK_ROOT=$(mktemp -d /private/tmp/agenthub-agent-comm-XXXXXXXX)
mkdir -p "$TASK_ROOT/fabric"
node experiments/agent-comm/fabric-probe.mjs "$TASK_ROOT/fabric"
```

The script records its inventory before launching, uses a dedicated
`AGENTHUB_HOME`, copies Codex file authentication into private temporary state,
and reads the existing Claude keychain credential without printing it. A private
prepared Claude credential file can instead be supplied through
`AGENTHUB_SPIKE_CLAUDE_CREDENTIAL_FILE`. Never commit credentials or raw transcripts.
No sandbox or permission bypass is requested; the existing launcher trusts only
the explicitly supplied repository hook source for this invocation.

On completion the probe saves compact results and a sanitized inventory, verifies
its owned process groups are absent, and removes temporary credentials, runtime
homes, workspaces, and logs. Repeated runs preserve earlier evidence under
`previousRun`; a new run writes the top-level assertions. Retained evidence is
research history and may be deleted together with this experiment directory.

## Resume recovery follow-up

`resume-probe.mjs` exercises the same disposable service with `recoveryMode:
"resume"`. The coordinator exits normally before its worker finishes. After a
restart, the service selects pending results whose coordinator has no live
process, then invokes `codex exec resume <session-id>` or
`claude -p --resume <session-id>` with the pending delivery as the prompt.
The test driver restarts the hub; the hub selects and resumes the coordinator.

The six live cases are two directions at each of three fault points:

1. A result is queued while the coordinator is completely stopped.
2. The hub crashes after receiving an acknowledgement but before committing it;
   the coordinator is also stopped. The next boot must redeliver the same ID.
3. The hub crashes after committing acknowledgement but before replying;
   the coordinator is also stopped. The next boot must not replay the result.

`acceptedAt`, injection attempts, and `consumedAt` are separate. Only an exact,
authenticated acknowledgement commits consumption. The fixture additionally
requires a secret random marker from the original conversation, omitted from the
resume prompt, to test context recovery. This marker is a test oracle, not a
proposed production credential. Duplicate acknowledgements are idempotent.

Workers are **labelled and visible**. The hub records ownership, role, delegation,
and runtime session ID. Claude uses `--name` and `claude agents --json`; Codex uses
`thread/name/set` and `thread/list` including `exec` sources. No application-level
filter hides these workers. Native desktop or subagent-tree visibility is not
tested by these queries.

```sh
TASK_ROOT=$(mktemp -d /private/tmp/agenthub-agent-comm-resume-XXXXXXXX)
mkdir -p "$TASK_ROOT/resume"
node experiments/agent-comm/resume-probe.mjs "$TASK_ROOT/resume"
node --test experiments/agent-comm/resume-state.test.mjs
```

An optional comma-separated third argument selects only the cases to rerun, for
example `codex:before-ack,claude:before-ack,codex:after-ack,claude:after-ack`.
Earlier results and inventories remain under `previousRun`; `latestMatrix`
selects the latest trial per scenario, including failures. Normal case-condition
waits allow up to fifteen minutes for the runtime's own provider retries; this
changes the test deadline, not the hub's acknowledgement semantics. Explicit
shorter startup, shutdown, and checkpoint bounds remain separate.

The resume probe requires an **unexpired** Claude access token from the existing
macOS keychain or `AGENTHUB_SPIKE_CLAUDE_CREDENTIAL_FILE`. It passes only that access
token in child-process environments and never copies a refresh token. An expired
token stops the batch; authenticate with `claude auth login` before retrying.
Temporary state is removed after owned groups are verified absent. The final
empty task directory and inventory can be removed after retaining the sanitized
repository evidence.

See the follow-up notes for what actually ran. Implemented checks are not evidence
of a successful live recovery.

The 2026-10-28 `latestMatrix` contains passing evidence for all six scenarios,
collected across three batches after authentication and provider-rate-limit
interruptions. Earlier attempts are retained separately in the same result file.

## Known prototype limits

- The original held-Stop mode has no persistent coordinator recovery. The
  follow-up adds a bounded experimental CLI resume loop, validated for the six
  scenarios above, with the remaining limits listed here.
- Its spawn retry check covers an existing reservation, not the crash window
  between launching an OS process and recording its PID.
- Message retries are not deduplicated for every operation. In particular, a
  retried `send` can enqueue a second message.
- Original held-Stop injection is recorded before the HTTP response is known to
  have reached the runtime. The resume mode tracks acknowledgement separately;
  launch/injection timestamps alone still do not prove model consumption.
- Runtime state can be stale after a restart; `held` persisted in JSON does not
  establish a currently live held connection.
- Credential scoping does not prevent a worker with filesystem access from
  reading another private configuration under the same OS account.
- Visibility queries cover the named CLI/API listings. They do not establish
  behaviour in desktop apps, native subagent views, or every history surface.
- Native child enrollment, native child control, and mixed-subtree cancellation
  are outside this initial experiment.
- Resume selection uses a single hub process and a PID-liveness check, with three
  attempts maximum. It has no leases, cross-host fencing, PID-reuse validation, or
  backoff. JSON replacement is atomic but is not an fsync/power-loss guarantee.
- CLI recovery requires runtime history and authentication to remain available.
  It does not reattach to a live session, guarantee model-level exactly-once
  behavior, or prove that a final response is saved after an acknowledgement.

The retained source includes small fixture hardening changes after exploratory
runs. The result files identify which assertions were actually measured; source
code that could perform an additional check is not evidence that it ran.
