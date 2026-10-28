# Implementation plan: MCP artifacts, review workspace, usage, checks and run titles

Status: proposed implementation plan. This document changes no runtime behaviour.
Date: 2026-10-25.

## Outcomes and scope

Deliver these five changes together as a coherent flow experience:

1. Install AgentHub as an MCP server through its CLI. Agents submit and retrieve
   versioned plans/reviews through AgentHub; conversation messages contain a summary
   and artifact reference instead of the full JSON.
2. Provide a navigable review workspace with a file tree, proper diffs, findings and
   immutable evidence of the code actually reviewed.
3. Display token totals on each run, with separate conversation/session and role
   breakdowns, model details and an explicitly separate hub-overhead subtotal.
4. Make current unresolved checks actionable and historical checks compact. Do not
   suggest that rerunning an old check recreates an earlier state of the code.
5. Automatically name each run from its task and let the user edit the title at
   any time. A manual title always takes precedence over automatic generation.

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
| Run titles | Run headers use the flow name; `server/task-summaries.mjs` generates task summaries | No distinct generated, user-editable title for each run |

Preserve existing flow definitions, schema contracts, gates, routing limits and
legacy message delivery while introducing the new contracts. The current schema
has four migrations; keep the API documentation aligned as new migrations land.

## 1. MCP installation and artifact handoffs

### CLI and client setup

Move `package.json`'s `bin.agenthub` from `server/hub.mjs` to a new CLI entry,
`cli/agenthub.mjs`. Parse the command before loading any server code: only the
default start command dynamically imports `server/hub.mjs`, which constructs the
hub and listens at module top level. MCP/help/install commands must not import it
or bind the hub port. `agenthub` without a subcommand continues to start the hub;
the direct `node server/hub.mjs` entry and existing service commands remain valid.
Proposed commands:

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
- Store long-lived client credentials in host-local protected configuration/secure
  storage. Never embed them in project files, command arguments, transcripts or
  dry-run output. Short-lived role enrollment and session handles have a distinct
  delivery contract below; they do not grant the client's general authority.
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

1. Extend launch registration to issue a short-lived, one-use enrollment token
   bound to the pending run, role and registration generation. Deliver it in the
   first startup prompt by design: it will appear in the provider transcript.
   Bind it to the observed provider session before allowing connect. For a role
   assigned to an existing session, deliver it through that session's startup
   handoff. Expire it with the startup window and revoke it on reassignment/end;
   reissuing enrollment invalidates the previous token.
2. The actual agent calls `agenthub_session_connect` with the enrollment token and
   a stable request ID through MCP. The hub consumes the token atomically and
   returns an opaque session handle scoped to that binding. A repeated identical
   request from the same authenticated client returns its recorded receipt after
   a lost response; a different request cannot reuse the token. Reject expired
   receipts/handles rather than resurrecting a revoked role.
3. Each tool call supplies that handle. Never store a single mutable "current
   role" on a shared MCP connection: multiple threads may use the same server.
4. Rotate/revoke handles on role reassignment and run termination. Define separate
   owner access for historical browsing; agents cannot impersonate the owner,
   approve gates, waive failures or edit another role's submissions.
5. The agent calls `agenthub_session_probe` with its handle and a small nonce
   payload. The tool exercises the artifact service's authorization, validation,
   committed write and read paths, returning the round-tripped payload and hash.
   Only a successful round trip records the protocol version, available operations
   and verified session, then releases the first work instruction. This is a
   defined probe operation, not an ordinary publish followed by an undefined
   discard action.

The long-lived bridge/client credential never enters agent prompts. Enrollment
tokens and role-scoped handles do enter prompt/tool history, so they are treated
as bounded capabilities: store token hashes or protected receipts as appropriate,
redact hub diagnostics, and revoke them when the binding ends. Do not promise to
erase credentials from provider-owned transcripts; the consumed enrollment token
cannot be used to enroll a second session.

Store probe records in `preflight_probes` with `purpose = preflight`, binding
generation and `expires_at` (ten minutes after creation). Limit payloads to 4 KiB;
use the same content validation and durable storage primitives as artifacts, but
do not create `artifact_revisions`, conversation messages or artifact-list events.
Return a typed probe ID that `agenthub_step_complete` always rejects. Delete expired
probes during startup/periodic cleanup; keep only the compact capability receipt
on the role. There is no production artifact or draft to discard.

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
| `agenthub_session_connect` | Enrollment token and stable request ID in; scoped opaque session handle and capability requirements out. Distinguish `unknown_token`, `expired_token`, `already_used`, `registration_pending`, `role_reassigned` and `run_ended`; identical authorized retries return the original valid receipt |
| `agenthub_session_probe` | Session handle and bounded nonce payload in; committed write/read verification, echoed content, hash and probe expiry out. Storage/read/authorization failures leave preflight incomplete; probes cannot complete steps |
| `agenthub_artifact_publish` | Submit content, schema, step execution ID, parent revision if any, and idempotency key; validate and return immutable artifact ID, hash and summary |
| `agenthub_artifact_get` | Read one exact revision; bounded structured sections/pages with complete/continuation metadata |
| `agenthub_artifact_list_findings` | Page stable finding IDs and short descriptions without repeating the entire review |
| `agenthub_artifact_get_finding` | Retrieve a complete finding, including location and suggestion |
| `agenthub_step_complete` | Complete a specific step execution using an artifact ID and short human-readable summary |
| `agenthub_run_context` | Read authorized role, current execution, required schema and exact input artifact/snapshot references |
| `agenthub_snapshot_get` | Read an authorized immutable snapshot's manifest or a file's source/diff with bounded pagination and coverage metadata; never substitute the live workspace |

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

Code-review completion also requires the evidence verification described below.
Persist its result against the execution; a committed completion receipt can say
`evidence_drift` or `evidence_unverifiable` while waiting for the user's Accept
action. Accept resumes the existing review gate/routing rules without rerunning
the review or requiring a reason.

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

Implementation notes (slice C, `docs/api.md`: Artifact revision, Step execution):
a completion is acknowledged as soon as its receipt is committed; its effects
(checks, routing, the next prompt) run afterwards and their stage is readable on
the execution (`effects.state`), resumed after a restart from the last recorded
stage. The HTTP API identifies the writer by the hub credential plus the declared
role and execution until slice D replaces that with role-scoped session handles.
Finding pagination covers review items and plan steps. Built-in prompts keep
rendering artifacts in full for the message transport; the ids are available to
templates (`{{artifacts.planId}}`, `{{execution.id}}`) for the compact handoffs
that slice D introduces with MCP-capable roles.

Implementation notes (slice D, `docs/api.md`: MCP; README: MCP server): the
bridge is dependency-free (JSON-RPC over stdio in `mcp/agenthub-mcp.mjs`) so
its installed copy under the hub home runs with the system Node without a
checkout's `node_modules`; the MCP SDK stays a test dependency (the round-trip
test drives the bridge with its client). The Codex adapter edits the
`[mcp_servers.agenthub]` table of `~/.codex/config.toml` itself rather than
calling `codex mcp add`, because the file edit can preview, detect a conflicting
user-owned table and remove exactly its own block; Claude Code uses `claude mcp
add` with the `user` or `local` scope, and the `project` scope (tracked
`.mcp.json`) is refused. The run's transport is chosen per run (`artifacts:
"mcp"`), never inferred; an MCP run holds each role's first instruction until
its probe succeeds. `agenthub_snapshot_get` is listed and answers
`snapshot_unavailable` until slice E. The role-scoped API is reachable by the
hub's owner credential with a handle header too, which is how the hub's own
tests exercise it. The installed command names the hub home (`--home`) because
a GUI client inherits no `AGENTHUB_HOME`, and `doctor` runs that command with
no `AGENTHUB_*` variable at all; lines a user adds to the installed entry are
kept through upgrades, and an entry whose command or args were changed by hand
is a conflict (`--force` overrides). Until a role's probe succeeds nothing it
says completes its step: such a Stop is recorded as `not-routed`, an API
completion is refused (`awaiting_connect`), and a completion retry is matched
to its receipt by `requestId` before the role's current execution is looked
at, so a retry never completes the role's next step.

## 2. Review workspace and immutable evidence

### Capture the code that a review refers to

Record a baseline for every code workspace before the run sends its first work
instruction, including shared-folder and bound-session modes. The existing
`workspace.baseCommit` only covers planned worktrees and is not sufficient.
Store each workspace's canonical repository/root, selected role(s), resolved base
commit, `baseKind` (`commit`, `empty-tree`, `file-manifest` or `unknown`) and
`baseSource`: `explicit`, `worktree-plan` or `head-at-start`. Resolve an
explicit base once; otherwise capture HEAD at start and label that choice in the
UI. Record the initial dirty/status manifest separately so pre-existing changes
are visible rather than attributed automatically to the run.

An unborn repository records an empty-tree baseline; a non-Git folder records a
file-manifest baseline and has no "committed changes" view. A new workspace added
on role reassignment gets a baseline before work begins there, with its own
membership interval; rebinding the same workspace must not silently move its base.
Unavailable baselines are explicit errors/coverage gaps, never today's HEAD
substituted retrospectively. Legacy runs lacking a base remain labelled unknown.

Capture a review snapshot when implementation completes, before the reviewer is
prompted. Attach its ID as the review execution's candidate evidence. For code
reviews use that workspace's recorded base and submitted state, not whatever HEAD
happens to be when the owner later opens the UI. Publish findings with the candidate
snapshot reference; verify their evidence status before accepting an approval.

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

Reviewers should prefer snapshot-backed source/diff reads. When they also use the
live worktree, re-check the same scoped content/status manifest when
`agenthub_step_complete` accepts the review, including newly eligible source files.
Use a bounded stable read and revalidate the execution generation before recording
the result. If files changed, preserve the review and its snapshot, show
**Files changed during review** with the changed paths, and let the flow run wait
for the user in the existing review UI. A missing or unreadable workspace shows
**Could not check for file changes** instead of claiming the comparison passed.

Provide **Accept** to continue using the submitted review, with an optional note.
No required reason or separate waiver workflow. Record the acceptance in run
history and retain the warning and original snapshot. Accepting the warning does
not discard the review's findings or change its verdict. **Re-review** remains an
optional alternative that captures a new snapshot and starts a new review under
the existing round limits. A repeated completion request returns the recorded
result without routing twice. The comparison detects changes still present at
completion, not edits made and reverted during review.

Use separate **Reviewed revision** and **Live workspace** modes, defaulting to the
reviewed revision. Live mode shows its identity and explicit refresh. Old reviews
without captured evidence show "historical source unavailable"; never fabricate
a snapshot of old code from today's files.

Implementation notes (slice E, `docs/api.md`: Review evidence; README: Review
evidence): baselines live on the run (`run.workspaces`, one record per canonical
folder with its base, the pre-existing changes and the roles' membership intervals)
and are taken in `deliverStep`, the moment before a role's first instruction goes out,
in every mode (a planned worktree's commit, an explicit `workspace.base` in folder
mode, else HEAD then; the empty tree on an unborn branch; a hashed file manifest, stored
as a blob, outside Git). A step declares what it reviews (`evidence: { role, exclude? }`;
the built-in code review steps do), and `enter()` captures the snapshot right after the
execution opens, before the prompt is rendered, so `{{snapshot.id}}` is in it; a
repair or returned execution inherits its parent's. Captures are Git reads only
(`git diff --name-status -M <base>` against the working tree, `status
--untracked-files=all`, `ls-tree`, `cat-file`, per-file `git diff`, `--no-index` for
untracked files), one at a time, with a listing taken before and after the content
read; blobs are content-addressed files written whole, the manifest a row that a
trigger keeps immutable, references in `blob_refs` for a reference-aware sweep.
Verification at completion recomputes the same listing from the same base and
compares statuses and hashes, so edits reverted during the review and content-neutral
commits are not drift; it runs after the checks and only once the turn is a review
(not a format failure), is recorded on the execution before routing, and pauses the run
at an `evidence` gate whose Accept resumes the existing review gate or route and whose
Re-review enters the step again as a `rereview` execution under `maxVisits`. Excluded files (the defaults, `AGENTHUB_SNAPSHOT_EXCLUDE`, a step's
`exclude`, and the hub's or the user's home when a workspace contains them) are
listed as omitted but never decide consistency or drift; files never read (over the
limits, past the count) are compared by size and modification time, and a non-Git
baseline that could not hash a file says so (`coverage`) rather than calling it
unchanged. Patches are charged to the same byte budget as content, and any budget
omission makes the snapshot incomplete. The capture is awaited inside the step
transition, so a stop or restart meanwhile is handled there: nothing is sent after a
stop, and a restart retakes the capture before the recovered prompt. The
`/code` and `/diff` endpoints stay the live adapter; `agenthub_snapshot_get` reads the
snapshot endpoints with the role's handle. Storage sizes are reported on `/api/state`;
a scoped cleanup preview of abandoned snapshots is left for the dogfood slice.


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
explicit live-mode adapter, not the source for historical evidence. Expose the
same snapshot reads through `agenthub_snapshot_get` for reviewers. Do not add a
snapshot-specific startup test or synthetic snapshot; report read failures when
the reviewer uses the tool. The artifact connection probe above remains unchanged.

Implementation notes (slice F, `docs/api.md`: Review workspace; README: Review
workspace): the workspace is one vanilla module (`ui/views/review-workspace.js`) over a
data layer (`ui/lib/review.js`) with two pure helpers delegated with their own unit
tests: `ui/lib/patch.js` (Git's unified diff parsed into files, hunks and numbered
lines; split-view pairing; whitespace-only detection; the unchanged ranges between
hunks) and `ui/lib/highlight.js` (a per-language line scanner whose output is always
escaped, with comment and string state carried across lines). Reviewed and live
sources are two adapters behind one change-set shape, so the rail, sections, anchors
and shortcuts are the same code; the live adapter is the existing `/diff` and `/code`
readers, read on demand and refreshed by hand. Large patches are not virtualized in
the DOM sense: they are loaded per file and per page (800 lines a request) only once a
section is open and in view, with a cache of each file's rendered table keyed by what
it depends on, which keeps the 50 ms re-render cadence cheap; the 200 KB
whole-workspace diff remains only in live mode, where the hub's limit is shown.
Owner drafts are rows (`review_drafts`, migration 8) keyed by run and pause with a
compare-and-swap revision; the UI debounces saves, hydrates a fresh draft from the
stored copy, and turns a lost race into a conflict bar rather than a merge. Viewed
state lives in the same draft. Browser tests drive a real hub and Chromium through
playwright-core (`test/review-ui.test.mjs`; like the other browser tests they skip,
rather than fail, when the cached Chromium is missing).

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
native adapters handle both incremental collection and historical backfill from
those records. Persist their file/event cursors and run bounded background batches;
never scan an entire home on each page render.

Keep `ccusage` out of the runtime and migration paths: it reads the same provider
logs and adds a second parser, not a new source of usage. Use a pinned version only
as an optional development/test-time cross-check over isolated fixtures, offline.
Its absence cannot affect collection or product coverage. Investigate discrepancies
against the source records instead of treating either parser as an unquestionable
oracle; do not add binary discovery, subprocess import or source precedence just
to reconcile native ingestion with ccusage output.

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

Add durable `usage_events`, native ingestion cursors and `usage_attributions`;
materialized totals are rebuildable. The cursors checkpoint incremental reads and
restartable backfill, not ccusage imports. Native transcript records and optional
live notifications share event identities, with transcript reconciliation replacing
provisional live observations rather than adding both. Do not add cumulative
session totals to already counted request deltas.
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
| Current unresolved shell failure or interrupted check | Retry with the command and folder it will run in, on the files as they are now |
| Invalid structured artifact | Show validation errors and the artifact revision; request/correct a new revision, not retry identical JSON |
| Passed or superseded historical validation | Result, evidence and timestamp; no prominent Retry |
| Historical shell check | Advanced **Run again on current code**; creates a new verification attempt |
| Finished run | Read-only history by default; optional new verification does not reopen or retroactively alter the run's outcome |
| Unvisited repair/check step | Hidden from results unless "Show unvisited steps" is enabled |

Checks against stored artifacts record the exact artifact revision. Shell checks
record their folder and command, result and output, duration and the time of the
round; they run on the files as they are and do not inspect or monitor the
repository (no per-check Git reads beyond a configured `git-clean` check or the
command itself). A matching later check may resolve an earlier failure under existing
identity rules, but never relabel the earlier failed attempt as passed. Waivers
continue to require a reason and apply only to the selected attempt.

Do not offer snapshot re-execution until an isolated executable environment is
actually supported: saved source/diffs alone do not reproduce dependencies or
services. Retrying a historical check must not deliver an agent prompt, consume a
flow round or replace the run's current handoff context. Backend authorization,
execution locks and late-result guards remain necessary even when the button is
hidden. Preserve API compatibility with explicit retry effects; document the
distinction between revalidation and execution against current code.

## 5. Automatic and editable run titles

Generate a concise, task-specific title for every new run through the configured
hub summarizer model, using the task and available project/repository name. For
example, a run of **Plan → implement → review** could become **Redesign HUDL
donation page**. Keep the flow name and stable run ID as separate metadata; naming
a run must not rename its flow, sessions, branches or worktrees.

- Start immediately with a readable deterministic fallback (a shortened task
  phrase, or flow name plus short run ID when no task is available). Generate the
  title asynchronously once; title generation never blocks startup or routing.
  If the hub model is disabled, unavailable or returns invalid content, keep the
  fallback and use bounded retries rather than repeatedly generating on reads.
- Show the title consistently in the run header, runs list/tree, overview cards,
  run links in conversations and the jump picker. Search matches title, flow name
  and ID. Truncated labels expose the full title through a tooltip.
- Provide an accessible **Edit title** action beside the run header. Editing
  supports Save/Enter and Cancel/Escape, preserves the draft on a failed save and
  displays validation errors inline. Active, paused and finished runs can all be
  renamed without changing their execution state or outcome.
- Persist the title with its source (`generated`, `manual` or `fallback`), revision
  and update time in run metadata in SQLite. Retain the generation input hash and
  model for provenance. Titles are plain text, trimmed and whitespace-normalized,
  with a limit of 120 Unicode characters; reject empty manual titles and control
  characters, and escape titles when rendering them.
- The rename API uses the expected title revision to detect concurrent edits.
  Save a manual edit atomically and broadcast it to connected views. An in-flight
  generation may write only if the input and title revision still match and the
  source is not manual. Neither later summaries, retries nor restarts may overwrite
  a manual title; concurrent manual edits return a conflict rather than silently
  losing the first save. Generated titles remain stable as the run progresses.
- Use the same bounded background pattern as task summaries (one job per run, one
  model call at a time, nothing generated on reads) and account for title-generation
  tokens in that run's hub-overhead subtotal, separately from role/session work. A
  separate title request and a separate queue are fine (implemented that way: the
  LLM gateway bounds calls in flight and counts the `title` purpose); combining it
  with the task-summary call is not a delivery requirement. New runs with short tasks still get titles even when no task
  summary is needed. Existing runs without titles keep a fallback and remain
  manually editable; opening them or migrating data does not trigger title
  generation. Preserve any already stored title without assuming it is safe to
  replace automatically.

## Delivery sequence and implementation map

Each slice should be independently reviewable, with its docs and focused tests.
No release claims all five outcomes until the end-to-end acceptance below passes.

| Slice | Work and likely files | Exit condition |
| --- | --- | --- |
| A: run titles | Title API and run persistence; `server/task-summaries.mjs`, `ui/views/runs.js` and other run labels | Generated/editable titles persist; manual edits win; navigation and search use the title |
| B: check history | `server/checks.mjs`, check APIs and run Checks UI | Current failures remain actionable; historical results stay compact and re-verification preserves the original outcome |
| C: foundations | `server/db.mjs`; new artifact/execution services; `server/schema.mjs`, `server/flows.mjs`; API contracts | Immutable revisions and durable idempotent completion, legacy adapter, restart/race tests |
| D: MCP and installation | New `cli/agenthub.mjs` bin target, MCP bridge/tools and installer adapters; `package.json`, `install.mjs`, `server/launch.mjs`, hooks/start forms | Install/doctor/uninstall work without disturbing other configuration; enrollment/probe contracts and real-session artifact round trip |
| E: review evidence | New snapshot/blob service and all-mode workspace baselines; `server/git.mjs`, `server/review-context.mjs`, completion/evidence metadata | Reviewed code remains available after later edits and worktree removal; file-change warnings offer Accept with an optional note; incomplete captures visible |
| F: review UI | `ui/views/review-source.js`, `ui/views/runs.js`, supporting UI modules/styles and review APIs | Tree/diff/finding navigation and durable owner drafts pass browser tests |
| G: usage | New collector/adapters/ledger; `server/db.mjs`, `server/llm.mjs`, transcript integration and usage UI | Session/run/role totals reconcile, attribution and missing-data states survive restart/backfill |
| H: dogfood and rollout | Built-in flow blueprints, documentation, integration fixtures and recorded exercise | Real desktop flow passes with MCP artifacts, snapshot review, usage totals, correct check history and generated/editable run titles |

Titles and check-history cleanup are independent and can ship first. Usage can
proceed independently after its ledger contract is settled. Snapshot capture
depends on execution identity, and the review UI depends on snapshots. Use the
existing SDK major unless a tested dependency upgrade is required; do not combine
an unrelated MCP SDK migration with the feature.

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
- Add compatible run-title metadata without changing run IDs or flow snapshots.
  Preserve existing titles; title-less legacy runs use deterministic fallbacks
  without paid model calls during migration.
- Blob storage uses temporary writes plus atomic rename and checksum validation.
  Publish database references only to complete blobs; recover interrupted writes
  and collect unreferenced blobs after a grace period. Deletion/retention must
  distinguish hidden runs from physically removed artifacts and message archives.
- Provide storage sizes and a scoped cleanup preview for incomplete uploads, probes,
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
  uninstall. Verify MCP/help/install commands do not import/start the hub and stdio
  has no non-protocol output. Test enrollment expiry, replay, reassignment, lost
  connect responses and probe expiry/exclusion/non-completability.
- A simulated client denied direct filesystem/localhost access still exchanges
  artifacts through its host MCP bridge; missing bridge permissions fail clearly.
- Snapshot tests cover committed/staged/unstaged/untracked changes, renames,
  deletions, binaries, symlink escape, changed-during-capture and resource limits.
  Cover explicit and HEAD-at-start bases for shared folders, bound sessions and
  worktrees, plus dirty-start, unborn, non-Git and reassigned workspaces. Mutate
  source between review start/completion and assert the warning, changed paths and
  Accept with or without a note; preserve the original evidence and findings, and
  ensure duplicate requests cannot advance twice. Test optional re-review and
  missing/unreadable workspaces too.
  Reopening after later commit/cleanup produces identical stored evidence.
- Browser tests cover tree/filter/shortcuts, split/unified modes, large file lists,
  collapse/viewed state, finding anchors, persisted drafts, concurrent owner edits,
  reconnects, keyboard focus and narrow layouts.
- Usage fixtures cover both providers' cumulative/delta rules, streaming duplicates,
  compaction, inherited forks, role swaps, reused sessions, missing prices,
  partial logs, late events and interrupted/repeated import. Assert the accounting
  invariants, not just UI formatting; optionally compare the same isolated fixtures
  with pinned ccusage. Product tests must pass with no ccusage binary installed.
- Check-history tests prove hidden historical Retry buttons do not change failure
  resolution, terminal gates or attempt history; new current-code verification
  cannot change the outcome of a finished run.
- Run-title tests cover generated and fallback names, short tasks, disabled/failed
  generation, bounded retries, Unicode/length/plain-text validation and legacy
  runs that stay editable without title calls on open or migration. Race a
  manual save against generation and another manual save; verify conflict handling
  and that manual titles survive restart and later summary refreshes. Browser
  tests cover keyboard editing, failed-save recovery, updates/search across run
  surfaces and renaming finished runs without changing their outcome. Attribute
  generation usage only to hub overhead.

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
   In a separate bounded review attempt, change a source file before completion
   and demonstrate the warning, then Accept without a note to continue. Verify
   the original snapshot and warning remain available in history.
5. Show run total, hub subtotal, role/session/model breakdowns and the session
   lifetime distinction. Reconcile provider totals with recorded counters and
   verify cached/child history is not counted twice. Any ccusage comparison is a
   separate developer cross-check, never a requirement of the running hub.
6. Demonstrate a real failed check followed by a fixing pass, then a finished run
   with compact history. An advanced current-code verification preserves the old
   result and does not restart agents or alter the finished outcome.
7. Show the automatically generated run title, edit it, and verify the new title
   appears in the list, header, conversation run links and jump search. Restart
   the hub and refresh summaries; the edited title must remain unchanged.
8. Record the exercise and document remaining client limitations honestly. Remove
   disposable artifacts; retain only explicitly inventoried evidence/history.

Completion means all five user-visible outcomes work across the claimed client
surfaces, not merely that the MCP server initializes or the schema migrations pass.
