# Implementation plan: MCP artifacts, review workspace, usage and checks

Status: proposed implementation plan. This document changes no runtime behaviour.
Date: 2026-10-25.

## Outcomes and scope

Deliver these four changes together as a coherent flow experience:

1. Install AgentHub as an MCP server through its CLI. Agents submit and retrieve
   versioned plans/reviews through AgentHub; conversation messages contain a summary
   and artifact reference instead of the full JSON.
2. Provide a navigable review workspace with a file tree, proper diffs, findings and
   immutable evidence of the code actually reviewed.
3. Display token totals on each run, with separate conversation/session and role
   breakdowns, model details and an explicitly separate hub-overhead subtotal.
4. Make current unresolved checks actionable and historical checks compact. Do not
   suggest that rerunning an old check recreates an earlier state of the code.

This is a local-first increment for Codex desktop/CLI and Claude desktop/CLI.
Hosted ChatGPT, remote machines, third-party agents and public MCP hosting require
their own adapters and capability checks; installing a local server does not make
them supported. No remote listener or hosted deployment is part of this increment.

### Starting point and dependencies

The plan PR targets `main` and contains documentation only. The implementation
baseline should include [PR #10](https://github.com/z3roshot/agenthub/pull/10), or
explicitly reconcile its equivalent changes before implementation starts. Do not
merge that PR or rewrite its history as a side effect of this plan.

Current components to extend:

| Area | Existing implementation | Gap |
| --- | --- | --- |
| Storage | `server/db.mjs`: SQLite, archived messages, run snapshots and membership intervals | Artifacts live inside run JSON; no independently addressable immutable artifact revisions |
| Structured output | `server/schema.mjs`, `server/flows.mjs`, `flows/schemas/`, `flows/blueprints/` | JSON is extracted from final assistant text; subsequent prompts repeat its content |
| Delivery | `server/delivery.mjs`, `server/read-instruction.mjs` in PR #10 | Large instructions are preserved but the fallback reader requires access to the hub's database path |
| Integration | `install.mjs`, `hooks/`, `server/launch.mjs`; MCP SDK already declared in `package.json` | Hook installation exists; no AgentHub MCP server or MCP installer |
| Review | `server/review-context.mjs`, `server/git.mjs`, `ui/views/review-source.js`, `ui/views/runs.js` | Live source and a bounded raw diff; evidence changes when the workspace changes |
| Usage | Provider transcripts; process-level aggregate counters in `server/llm.mjs` | No durable per-session, per-run or per-role usage ledger |
| Checks | `server/checks.mjs`, flow retry/waiver logic, run Checks UI | Passed old checks still offer Retry; schema validation and running current code look equivalent |

Preserve existing flow definitions, schema contracts, gates, routing limits and
legacy message delivery while introducing the new contracts. Correct the API
documentation's stale schema-version description when the migrations land.

## 1. MCP installation and artifact handoffs

### CLI and client setup

Introduce a CLI dispatcher without changing the existing service entry point.
`agenthub` without a subcommand continues to start the hub; existing direct
`node server/hub.mjs` and service commands remain valid. Proposed commands:

```sh
agenthub mcp install --client codex --scope user
agenthub mcp install --client claude-code --scope project --project /path/to/repo
agenthub mcp install --client claude-desktop --scope user
agenthub mcp install --client codex --scope user --dry-run
agenthub mcp status --client codex
agenthub mcp doctor --client codex
agenthub mcp uninstall --client codex --scope user
agenthub mcp serve --profile local
```

All commands above are proposed, not currently available. Require an explicit
client; never silently edit every installed application's configuration.

Use a small stdio MCP bridge launched by the client. It talks to the existing hub
service through its authenticated local API; it never starts a second hub or opens
the live database for writing. The agent's shell need not access localhost or
AgentHub's private directory. The bridge still needs host permissions and a working
connection: MCP is not a sandbox bypass. Keep protocol output on stdout and logs
on stderr, as required by the [MCP transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).

Installer requirements:

- Use a stable, versioned installation location with an absolute runtime/launcher
  path. Do not point user configuration at a disposable checkout, rely on a GUI
  shell's PATH, or download an unpinned package each time a client starts.
- Implement client adapters that preserve unrelated settings and comments. Prefer
  supported client configuration commands where they offer the required scope.
  Validate, preview, then atomically update only the AgentHub entry. Refuse a
  conflicting user-owned entry instead of overwriting it.
- Installation is idempotent; uninstall removes only owned, unchanged entries.
  Keep a bounded local installation manifest for upgrade/uninstall recovery;
  preserve concurrent user edits and report conflicts. Do not turn installation
  into an accumulating directory of timestamped backups.
- Store credentials in host-local protected configuration/secure storage. Never
  embed them in project files, command arguments, transcripts or dry-run output.
  A project entry references an installed profile. If a client requires a
  host-specific launcher path, use its supported local-only project scope; refuse
  to add that path to tracked configuration. If no suitable scope exists, report
  it as unsupported and offer user scope. A portable shared-config export is a
  separate feature; installation never commits client configuration.
- Report installed, hub reachable, client loaded, session verified and restart
  required as separate states. Configuration presence alone is not a successful
  connection. Do not restart an application containing active user sessions.

Client support must be tested by surface, not inferred from the product name:

| Adapter | Initial approach | Verification requirement |
| --- | --- | --- |
| Codex CLI and local desktop host | Supported MCP CLI/configuration; one entry where the host shares configuration | Both surfaces discover the tools and perform an artifact round trip |
| Claude Code CLI | Supported `claude mcp` configuration with selected scope | Trust/approval respected; tools available in the actual launched session |
| Claude desktop Code sessions | Verify which configuration/runtime that surface consumes | Do not assume a Claude chat connector is available to its Code session |
| Claude desktop local chat | Supported local MCP configuration or packaged `.mcpb` installation | Report any required app-side installation step; no false claim of automatic activation |

Codex documents shared local MCP configuration and stdio support in its
[MCP guide](https://learn.chatgpt.com/docs/extend/mcp). Claude Code documents its
[MCP commands and scopes](https://code.claude.com/docs/en/mcp). Claude desktop also
supports [local extensions](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop).
Verify the installed client versions before implementing adapters; do not assume
all of these surfaces accept identical configuration or approval behaviour.

### Role identity and preflight

The bridge authenticates as an installed client, but that is not permission to
write as any flow role. MCP client metadata is not a trustworthy thread identity.
Provision a protected local client credential during setup. New mutation endpoints
require it and the role capability even when the existing hub is configured for
tokenless local UI access; loopback location alone is not authorization. Do not
give agents the owner's general API credential or change legacy UI access as an
incidental compatibility break.

1. The existing launch registration creates a one-use enrollment token bound to
   the pending run, role and observed provider session.
2. The actual agent calls `agenthub_session_connect` through MCP. The hub checks
   registration and returns an opaque session handle scoped to that binding.
3. Each tool call supplies that handle. Never store a single mutable "current
   role" on a shared MCP connection: multiple threads may use the same server.
4. Rotate/revoke handles on role reassignment and run termination. Define separate
   owner access for historical browsing; agents cannot impersonate the owner,
   approve gates, waive failures or edit another role's submissions.
5. Preflight reads a probe and writes/discards a small draft through the same MCP
   tools. The hub records the protocol version, available operations and verified
   session, then releases the first work instruction. Draft probes expire and are
   excluded from the conversation and artifact lists.

The run setup UI shows capability per role and explains failures such as missing
tools, denied approval, unavailable bridge or offline hub. For newly created
artifact-enabled flows, block work until all required roles pass. An owner may
explicitly choose legacy message mode for the run; never silently fall back to a
private database path or accept a partial read. Old runs retain their recorded
transport. A mid-run MCP failure pauses delivery with a recoverable state.

### Artifact service and tools

Create a shared artifact service behind MCP and the local HTTP API. The hub owns
validation, transactions, authorization and routing; adapters do not duplicate
that logic. Proposed tools:

| Tool | Contract |
| --- | --- |
| `agenthub_artifact_publish` | Submit content, schema, step execution ID, parent revision if any, and idempotency key; validate and return immutable artifact ID, hash and summary |
| `agenthub_artifact_get` | Read one exact revision; bounded structured sections/pages with complete/continuation metadata |
| `agenthub_artifact_list_findings` | Page stable finding IDs and short descriptions without repeating the entire review |
| `agenthub_artifact_get_finding` | Retrieve a complete finding, including location and suggestion |
| `agenthub_step_complete` | Complete a specific step execution using an artifact ID and short human-readable summary |
| `agenthub_run_context` | Read authorized role, current execution, required schema and exact input artifact/snapshot references |

Expose corresponding authenticated `/api/artifacts` and step-completion operations
for the bridge and UI. Optional MCP resources can use `agenthub://artifacts/<id>`;
tools are the portable baseline. Never treat such a URI as a filesystem path.

For clients that prefer writing JSON locally, add an import helper:

```sh
agenthub artifact publish --file ./review.json --execution <execution-id>
```

The client helper reads an allowed local file and sends its bytes. The hub does
not accept arbitrary client-supplied filesystem paths to read. Direct MCP payloads
remain available when the agent cannot run the helper. Export/download is optional
and writes only to an explicitly chosen destination.

Use the existing `plan.v1`, `review.v1`, `design.v1` validation and cross-field
rules. Return actionable field errors without completing the step. Require an
explicit supported schema version. Start with a documented 2 MiB JSON artifact
limit and bounded tool responses; return an explicit size error, never truncate a
submission or manufacture valid JSON from incomplete text. Retrieval supports
whole content when within the negotiated response budget, otherwise stable
section/finding pagination with the revision, hash, total count and continuation.

### Storage and exactly-once flow effects

Add immutable `artifact_revisions` containing identity, run, role, provider session,
step execution, schema/kind, canonical JSON, content hash, summary, creation time
and optional parent revision. Store owner amendments as new revisions with a
decision audit; retain the original review and stable finding IDs, including which
were dropped or changed. An artifact is not identified by a mutable "latest" path.

Add `step_executions` and durable completion receipts/outbox records. A step visit,
format repair and role reassignment must have explicit execution identities;
step name and timestamp alone are insufficient. Preserve existing round budgets.

Publishing an artifact does not advance the flow. Completion must atomically:

1. Verify the active run, role binding, execution generation and artifact ownership.
2. Reject stale/wrong-role completions without changing state.
3. Persist the selected revision and an idempotent completion receipt.
4. Enqueue check/routing work durably; acknowledge only committed acceptance.

A worker runs checks and applies the existing gate/routing rules, recording the
result before dispatching the next instruction. Crash/retry must not route twice.
External shell checks cannot generally promise exactly-once execution: preserve
started attempts and surface an interrupted/unknown result rather than silently
rerunning commands after a crash. Reads and duplicate completion requests are safe.

Stop hooks remain lifecycle observations. For an MCP-completed execution, a later
Stop/summary cannot complete it again or be mistaken for the next step's answer.
Test the race where the next prompt arrives before the previous Stop hook. Legacy
JSON-in-message output is adapted into the same artifact/completion service for
legacy runs, with the original archived message retained as provenance.

The next role receives a compact assignment, exact artifact IDs, required sections
and a snapshot ID where applicable. No full JSON duplication in every handoff.
The UI renders an artifact card with summary, schema/version and open/download
actions. Validation uses stored structured data, not the summary. Reading full
artifacts still consumes model tokens; storage does not make model context free.

## 2. Review workspace and immutable evidence

### Capture the code that a review refers to

Capture a review snapshot when implementation completes, before the reviewer is
prompted. Attach its ID to that review execution and every resulting finding.
For code reviews use the run's recorded base commit and the submitted workspace
state, not whatever HEAD happens to be when the owner later opens the UI.

Store a snapshot manifest plus content-addressed blobs under the hub's managed
artifact directory. Metadata includes repository/workspace identity, base/head
commits, capture time, branch, file statuses, modes, old/new paths, hashes and
captured before/after content. Capture committed changes since the run base as well
as staged, unstaged and eligible untracked changes. Ignore rules and explicit
exclusions apply; record missing, oversized, binary and excluded files visibly.
Do not change the index, stash work, create commits or modify the worktree to capture.

Default exclusions cover credentials, runtime databases and task scratch data;
show omitted paths/reasons so exclusions cannot silently hide a changed source
file. Untracked source eligibility is explicit in the manifest. Symlink targets
outside the workspace, devices and FIFOs are never followed. Bound file sizes,
total capture bytes and concurrent work; an incomplete snapshot is labelled
incomplete and cannot be presented as a complete review of the change.

Capture under a workspace mutation guard where AgentHub controls writers, then
check the file/status manifest again. Retry a bounded number of times or return
"workspace changed during capture" if consistency cannot be established. The
snapshot is immutable after publication. Commit/reset, later edits or worktree
cleanup must not alter its diff or source excerpts. Do not claim arbitrary test
commands ran against the snapshot if they actually ran in a mutable checkout.

Use separate **Reviewed revision** and **Live workspace** modes, defaulting to the
reviewed revision. Live mode shows its identity and explicit refresh. Old reviews
without captured evidence show "historical source unavailable"; never fabricate
a snapshot of old code from today's files.

### Navigation and rendering

- A resizable, collapsible file rail with folder tree and flat list, fuzzy filename
  filter, added/deleted/renamed/binary status and added/removed line counts.
- Previous/next file and hunk controls with documented keyboard shortcuts. Keep
  selection, scroll position and expanded folders when switching to a finding.
- Unified and side-by-side diffs, line numbers, syntax highlighting, whitespace
  toggle and expandable unchanged context. Render patch text as escaped data.
- Collapsible file sections, expand/collapse all, and per-review "Viewed" state.
  Lazy-load and virtualize large patches; replace the whole-workspace 200 KB cap
  with a file manifest and bounded per-file/hunk requests. Show explicit limits.
- Findings linked to snapshot paths and line anchors; next/previous finding,
  severity/status filters, Keep/Drop/Edit and an owner note remain available.
  Renames/deletions and findings without a location have deliberate presentations.
- Persist owner drafts and viewed state keyed to review revision and owner, with
  optimistic concurrency. Refresh/reconnect must not erase edits; changed reviews
  show a conflict instead of silently applying a draft to a different revision.
- Preserve keyboard focus, readable contrast and small-screen navigation. No
  entire-file scroll trap or tiny-only click target for source/finding navigation.

Suggested APIs: snapshot metadata/file list, paged file diff, source lines at a
snapshot revision, and review-draft/viewed-state endpoints. Cache keys include
snapshot ID, path, diff mode and context range. Keep working-tree readers as an
explicit live-mode adapter, not the source for historical evidence.

## 3. Tokens per run, conversation/session and role

### Product contract

Every run has a compact **Tokens** total in its header and a detailed Usage view.
The view separates agent work from **Hub overhead**, and also shows a combined
total. Role rows expand into the sessions that held that role; a session may
appear under more than one role with only its attributed portions in each row.

Conversation and session views refer to the same underlying provider-session
ledger, not two independent counters. Show both lifetime session usage and the
portion attributed to the selected run. Include model breakdowns, input/output,
cache reads/writes, reasoning where reported, refresh time, data source and
coverage (complete/partial/unavailable). Unknown usage is not zero. Token totals
must remain available when no price is known; estimated cost is labelled and
is not represented as the subscription bill.

Keep the UI readable by abbreviating large counts, with exact numbers on demand.
Explain that totals include repeatedly processed cached context, not just unique
words in the conversation. Do not infer tokens from message character counts.

### Collection and normalization

Use an adapter interface producing normalized usage events, not shell output
embedded in the UI. Initial sources are Claude and Codex local transcript records;
use `ccusage` JSON for verified historical import/reconciliation where supported.
Detect the installed version and capabilities, pin the supported contract, and
run it asynchronously/offline for token import. Never install packages implicitly
or invoke a full-home scan on each page render. A missing/unsupported binary must
not disable native collection or turn missing records into zeroes.

`ccusage` supports [per-session JSON lookup](https://ccusage.com/guide/session-reports)
and describes [Codex replay/compaction accounting](https://ccusage.com/guide/codex/).
Codex also documents live [`thread/tokenUsage/updated` events](https://learn.chatgpt.com/docs/app-server#turn-events).
Use live events only through an available supported connection; don't resume a
user's thread just to collect usage. Transcripts remain the reconciliation path.

Canonical fields per event:

```text
provider + providerSessionId + sourceEventId/dedupKey
providerRequestId/turnId (when available), timestamp, model, sourceVersion
inputUncached, inputCacheRead, inputCacheWrite, outputTotal
reasoningOutput (subset of outputTotal where the provider reports it that way)
sourceTotal, normalizedTotal, coverage, pricingSource/version (optional)
```

Normalization must be provider-specific. Codex cumulative input can already
include cached input; do not add cached tokens to it a second time. Claude cache
creation/read fields are separate input categories. Nested cache-duration and
iteration breakdowns are not additional top-level usage. Reasoning is not added
again when included in output. Preserve raw counter metadata for audit and handle
counter resets, repeated cumulative samples, streaming duplicates, transcript
rotation, archived copies and forked/replayed parent history. Compaction requests
may be separate events: reconcile them once by provider identity, not by summing
every record containing the word "usage".

Add durable `usage_events`, import cursors and `usage_attributions`; materialized
totals are rebuildable. Native and ccusage imports share deduplication keys/source
precedence. Do not add a whole-session ccusage total to already imported events.
When event-level attribution is unavailable, retain a session-only aggregate and
mark the run split partial rather than inventing precision.

### Attribution and invariants

Capture a provider usage baseline at binding/start, checkpoints at role swaps and
step handoffs, and final reconciliation after transcript flushing. Prefer known
request/turn associations over wall-clock ranges. Record the ambiguity when a
reused session has an in-flight request spanning a boundary. Late records update
their original run/role, not whichever run is active when the collector sees them.

- Run agent total equals the sum of its attributed role/session portions; those
  are alternate groupings of the same events, never numbers to add together.
- Session lifetime includes work outside runs. That unrelated work is excluded
  from run totals. A request cannot be charged twice across overlapping bindings.
- Child sessions appear separately when discovered; an optional inclusive parent
  view must not count inherited history or count child usage twice in a run.
- Hub calls gain purpose (`summary`, `digest`, `check`, `routing`, `topic`) and
  run/session attribution where known. Persist their usage per request, including
  reported usage from failed requests. Cross-run digests remain shared hub overhead
  rather than being assigned in full to every affected run.
- Restart, backfill and repeated imports are idempotent. Recomputed totals equal
  incremental totals; corrections remain explainable through source provenance.

Expose `/api/runs/:id/usage` and `/api/sessions/:id/usage` with breakdowns and
coverage, plus a bounded usage-change event for UI refresh. Price lookup is a
separate optional process with recorded model/rate/version assumptions. It must
not block collection or label unknown model pricing as a zero-cost call.

## 4. Checks: current actions versus history

Keep the existing immutable attempt records and supersession/waiver rules. The
main Checks view shows unresolved failures and current/in-progress verification.
Passed and superseded attempts move into a compact, expandable history; steps
never visited are hidden there by default. The Flow view still shows the complete
definition, including possible format-repair paths.

| Condition | Primary presentation/action |
| --- | --- |
| Current unresolved shell failure or interrupted check | Retry with command, workspace and the revision/state it will actually inspect |
| Invalid structured artifact | Show validation errors and the artifact revision; request/correct a new revision, not retry identical JSON |
| Passed or superseded historical validation | Result, evidence and timestamp; no prominent Retry |
| Historical shell check | Advanced **Run again on current code**; creates a new verification attempt with current provenance |
| Finished run | Read-only history by default; optional new verification does not reopen or retroactively alter the run's outcome |
| Unvisited repair/check step | Hidden from results unless "Show unvisited steps" is enabled |

Checks against stored artifacts record the exact artifact revision. Shell checks
record commit, workspace fingerprint, command/configuration hash, environment
information where available, start/end times and detected source changes during
execution. A matching later check may resolve an earlier failure under existing
identity rules, but never relabel the earlier failed attempt as passed. Waivers
continue to require a reason and apply only to the selected attempt.

Do not offer snapshot re-execution until an isolated executable environment is
actually supported: saved source/diffs alone do not reproduce dependencies or
services. Retrying a historical check must not deliver an agent prompt, consume a
flow round or replace the run's current handoff context. Backend authorization,
execution locks and late-result guards remain necessary even when the button is
hidden. Preserve API compatibility with explicit retry effects; document the
distinction between revalidation and execution against current code.

## Delivery sequence and implementation map

Each slice should be independently reviewable, with its docs and focused tests.
No release claims all four outcomes until the end-to-end acceptance below passes.

| Slice | Work and likely files | Exit condition |
| --- | --- | --- |
| A: foundations | `server/db.mjs`; new artifact/execution services; `server/schema.mjs`, `server/flows.mjs`; API contracts | Immutable revisions and durable idempotent completion, legacy adapter, restart/race tests |
| B: MCP and installation | New CLI dispatcher, MCP bridge/tools and installer adapters; `package.json`, `install.mjs`, `server/launch.mjs`, hooks/start forms | Install/doctor/uninstall work without disturbing other configuration; real-session preflight and sandbox-safe artifact round trip |
| C: review evidence | New snapshot/blob service; `server/git.mjs`, `server/review-context.mjs`, artifact metadata | Reviewed code remains available after commit, edits and worktree removal; incomplete captures visible |
| D: review UI and checks | `ui/views/review-source.js`, `ui/views/runs.js`, supporting UI modules/styles; check APIs | Tree/diff/finding navigation, durable owner drafts and historical-check behaviour pass browser tests |
| E: usage | New collector/adapters/ledger; `server/db.mjs`, `server/llm.mjs`, transcript integration and usage UI | Session/run/role totals reconcile, attribution and missing-data states survive restart/backfill |
| F: dogfood and rollout | Built-in flow blueprints, documentation, integration fixtures and recorded exercise | Real desktop flow passes with MCP artifacts, snapshot review, usage totals and correct check history |

Usage can proceed independently after its ledger contract is settled. Snapshot
capture depends on execution identity, and the review UI depends on snapshots.
Ship check-history decluttering early if useful, without weakening unresolved
failure gates. Use the existing SDK major unless a tested dependency upgrade is
required; do not combine an unrelated MCP SDK migration with the feature.

## Migrations, compatibility and cleanup

- Use numbered, transactional SQLite migrations with foreign keys/indexes and
  explicit compatibility checks. Test upgrade, interrupted upgrade and newer
  schema rejection using disposable fixture databases.
- Import existing stored artifacts into deterministic legacy revision IDs with
  original run/message provenance. Mark missing execution/snapshot information
  unknown. Do not mutate flow snapshots or guess historical source content.
- Backfill usage in bounded batches with durable cursors and progress/coverage.
  Preserve original provider logs and tolerate missing or malformed records.
- Keep old runs in their recorded transport mode. New built-ins request MCP
  artifact capability only when the verified role setup supports it.
- Blob storage uses temporary writes plus atomic rename and checksum validation.
  Publish database references only to complete blobs; recover interrupted writes
  and collect unreferenced blobs after a grace period. Deletion/retention must
  distinguish hidden runs from physically removed artifacts and message archives.
- Provide storage sizes and a scoped cleanup preview for draft uploads, probes,
  abandoned snapshots and development runs. Preserve blobs referenced by retained
  reviews; shared hashes require reference-aware deletion.
- Every implementation/dogfood task records its temporary home, fixtures, runs,
  worktrees and owned processes. Keep test data in a task-specific temporary root,
  use managed worktree cleanup, and never sweep unrelated user sessions.

## Acceptance and verification

### Automated coverage

- Artifact validation, exact revision reads, finding pagination and explicit size
  errors; Unicode and large reviews never silently clipped. Owner edits retain
  originals; stale revisions and wrong-role writes are rejected.
- Duplicate publication/completion, lost response, crash before/after receipt,
  restart during checks, delayed Stop, role swap, expired capability and stale
  delivery cannot skip a gate, advance twice or complete the wrong execution.
- Installer fixtures for supported clients/scopes, spaces in paths, absent PATH,
  malformed config, concurrent edits, conflict refusal, idempotent upgrade and
  uninstall. Verify stdio has no non-protocol output.
- A simulated client denied direct filesystem/localhost access still exchanges
  artifacts through its host MCP bridge; missing bridge permissions fail clearly.
- Snapshot tests cover committed/staged/unstaged/untracked changes, renames,
  deletions, binaries, symlink escape, changed-during-capture and resource limits.
  Reopening after commit/cleanup produces identical stored evidence.
- Browser tests cover tree/filter/shortcuts, split/unified modes, large file lists,
  collapse/viewed state, finding anchors, persisted drafts, concurrent owner edits,
  reconnects, keyboard focus and narrow layouts.
- Usage fixtures cover both providers' cumulative/delta rules, streaming duplicates,
  compaction, inherited forks, role swaps, reused sessions, missing prices,
  partial logs, late events and interrupted/repeated import. Assert the accounting
  invariants, not just UI formatting.
- Check-history tests prove hidden historical Retry buttons do not change failure
  resolution, terminal gates or attempt history; new current-code verification
  cannot change the outcome of a finished run.

Run focused tests per slice and the complete suite before integration. Changes to
installer/config parsing and migrations are verified on fixtures before touching
real client configuration. A documentation-only plan PR requires link/content and
diff checks, not the application test suite.

### Real AgentHub acceptance flow

Use one clearly labelled development plan → implement → review run in AgentHub,
with Codex and Claude desktop sessions and findings-only owner pauses. Keep all
artifacts/processes in its cleanup inventory. Verify CLI variants separately.

1. Install through the proposed CLI and show connection/preflight for each role.
2. Publish a deliberately large valid plan/review through MCP. The chat shows a
   short summary/card; the next role reads complete content by ID without access
   to the hub's private filesystem. Restart the hub between submission and
   retrieval and demonstrate recovery without duplicate routing.
3. Review actual changes using tree, file/hunk navigation and findings. Amend a
   real finding and drop one only if there is a defensible reason; preserve the
   original and owner decision in the artifact history.
4. Commit or change the workspace after the review; reopen the review and verify
   its saved diff is unchanged, with live changes explicitly separated.
5. Show run total, hub subtotal, role/session/model breakdowns and the session
   lifetime distinction. Reconcile provider totals with ccusage/recorded counters
   and verify cached/child history is not counted twice.
6. Demonstrate a real failed check followed by a fixing pass, then a finished run
   with compact history. An advanced current-code verification preserves the old
   result and does not restart agents or alter the finished outcome.
7. Record the exercise and document remaining client limitations honestly. Remove
   disposable artifacts; retain only explicitly inventoried evidence/history.

Completion means all four user-visible outcomes work across the claimed client
surfaces, not merely that the MCP server initializes or the schema migrations pass.
