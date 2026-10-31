# Continuation notes: unattended setup and recovery

Date: 2026-10-29. These notes track the continuation after the
[milestone-one review](agent-comm-astra-milestone-one-results-2026-10-29.md).
They are implementation and verification notes, not a broader architecture
decision or a claim of native-subagent equivalence.

The documented A–F slices are implemented. This continuation addresses three
remaining operational gaps before expanding task concurrency or transports:

| Slice | Scope | Exit condition |
| --- | --- | --- |
| G: unattended permission diagnostics | An opt-in, read-only CLI audit of the seven connection/delegation tools in the inspected runtime configuration. | Report configured grants, missing grants, ask/deny rules and uncertainty separately. Never infer effective runtime permission from bridge connectivity or silently grant access. |
| H: external coordinator liveness | Distinguish live, dead and unknown observations; refresh the PID on a manual same-session resume. | Unknown liveness retains pending deliveries and produces one actionable alert. A stale UI status or missing PID cannot authorize another runtime process. Late hooks must not end a newer observed session. |
| I: durable worker naming | Retry failed Codex thread naming with bounded backoff and durable state. | Transient failure and restart recover; concurrent calls deduplicate; old attempt/session responses cannot overwrite the new target. Slow naming must not block result recovery. |

The CLI diagnostics inspect configuration without model inference. They cannot
prove the effective policy of every runtime invocation: managed policy, command
line overrides, additional configuration layers and runtime approval decisions
can still change the result. Bridge connectivity remains a separate check.

Run the audit with `agenthub mcp doctor --client codex --headless --cwd
<project>` or the equivalent `--client claude-code`; add `--json` for per-tool
findings and inspected source paths. Ordinary doctor behavior is preserved.
The parser uses pinned `smol-toml@1.9.1`; unsupported or malformed relevant
settings produce uncertainty, without echoing configuration contents. Claude
permission wildcards use bounded matching, including adversarial patterns.

External coordinator tracking does not give the hub ownership of a hand-started
process. The hub must not kill that process to make recovery convenient. When
the evidence is insufficient, it retains the pending delivery and explains why
automatic resume is blocked.

Observed replacement PIDs, retired PIDs and conflicting process evidence
survive restart. External observations are recorded before ordinary hook
deduplication. PID-less restarts, missing identity after a PID was established,
and overflow of the bounded observation lists require fresh enrollment;
later known activity does not erase the uncertainty. Alerts are deduplicated
within an uncertainty episode and become visible again for a later episode.

Codex worker naming makes at most three attempts per runtime session, with exponential
backoff and restart recovery for stale pending requests. One naming helper
runs at a time, independently of result delivery. Its slot is released only
after the helper exits, including when shutdown must escalate from SIGTERM to
SIGKILL. A response for an older attempt or session cannot label the current
target successful.

The stronger process birth/UID/group ownership model, parallel worker tasks,
nested delegation, native-child control, persistent transports and reconnect
experiments remain separate work. These slices do not broaden the existing
one-task-per-coordinator contract.

The user chose to pause after these operational slices. No additional
concurrency, transport or UX work is included in this continuation.

Verification: **208 automated checks passed** — 180 from `npm run test:backend`
and 28 CLI/shared-path compatibility tests. The focused recovery review also
passed 50 checks before the aggregate run; these overlap and are not added to
the total. Coverage includes both runtime identities across restart, stale and
PID-less hooks, repeated unknown-liveness alerts, bounded naming retries and
TERM-resistant naming helpers. Independent source review found no remaining
actionable issue within this scope. `git diff --check` passed.

Tests used disposable hub state and fake runtimes. No new live model inference,
global runtime configuration change or live-hub dogfooding was performed.
Earlier live-model results remain historical evidence for the milestone-one
code and its explicitly configured permissions, not acceptance of these new
changes against every current provider policy.

The [verification record](../experiments/agent-comm/follow-up-slices-review-checks.json)
contains command results and source hashes; the
[cleanup inventory](../experiments/agent-comm/follow-up-slices-inventory.json)
now retains a concise scoped-cleanup summary; raw fixture identifiers were removed
after cleanup and remain available in earlier commits. All 91 recorded process/group
candidates were absent before the exact task root was removed, including its
60 remaining fixture databases, raw logs, private configurations and npm cache.
Focused tests had already removed their own fixtures. Only sanitized evidence,
implementation sources and the declared dependency remain. The code changes
are local and uncommitted.

The subsequent [extended testing notes](agent-comm-astra-extended-testing-2026-10-29.md)
record additional fault-injection findings, corrections and fresh acceptance
results. The counts and hashes above describe this earlier verification point.
