# Draft plan for subagent usage accounting

2026-10-31. Draft for discussion and implementation sequencing, not an approved
contract or a statement that these capabilities are implemented. Exact provider
identities and storage changes depend on the evidence checks below.

Extend AgentHub's existing usage ledger to include native Claude/Codex subagents
and AgentHub workers. Preserve direct totals, add descendant and inclusive
totals, and disclose missing data. Native agents remain owned by their runtimes;
AgentHub observes their usage without enrolling, launching, resuming, or taking
control of them.

This follows the [original usage plan](implementation-plan-artifacts-review-usage.md#3-tokens-per-run-conversationsession-and-role)
and extends the [current usage API](api.md#usage-accounting). It is separate from
the enrollment and peer communication work.

## Intended behavior

- **Direct** is usage produced by the selected session itself. Existing API fields
  and their meaning remain compatible.
- **Descendants** is usage produced by its delegated children and their children,
  counted once across native and AgentHub relationships.
- **Inclusive** is the union of direct and descendant usage. Retain the breakdown
  by child, runtime, model, run, and role where those associations are known.
- A coordinator using 50k tokens with workers using 20k and 30k shows direct 50k,
  descendants 50k, inclusive 100k. A nested worker adds only its own new usage;
  do not add both a child's inclusive total and its descendants again.
- Missing child data leaves the observed subtotal available but makes inclusive
  coverage partial. No observed usage is unavailable, not a verified zero.

Totals represent provider-reported tokens and estimated API cost. They are not
unique context tokens or the user's subscription bill. Shared Hub requests stay
in their existing overhead bucket, outside coordinator descendant totals.

## Current implementation and gaps

| Area | Current behavior and implication |
| --- | --- |
| [Collector](../server/core/usage.mjs), `Usage.tick()` | Collects sessions with a transcript path and excludes `helper` sessions. Usage discovery depends on the hub's session registry. |
| `usageEvent()` in the same file | Skips Claude `isSidechain` messages. Codex tracks cumulative counters and inherited history, but also treats `parent_thread_id` as a fork indicator. Simply removing the helper filter is insufficient. |
| [Codex discovery](../server/transport/adapters.mjs) and [hub synchronization](../server/core/hub.mjs) | Already read catalog/header metadata, including some parent relationships. Archived or catalog-only helpers need not become hub sessions; visibility decisions must not determine accounting coverage. |
| [Ledger](../server/core/db.mjs) | `usage_events` deduplicates by `(session_id, event_key)`; `usage_cursors` checkpoints each session/file. There is no durable accounting graph for native children. |
| [Delegation](../server/core/delegation.mjs) | Persists `delegatedBy`, coordinator/worker task IDs, attempts, and eventual session IDs. A discovered worker with a readable transcript can already contribute its own direct usage; there is no coordinator rollup. |
| Attribution and [usage UI](../ui/views/usage.js) | Run accounting uses binding intervals and includes comparison child runs once. The UI explicitly labels totals as excluding subagents. Neither should silently change meaning. |

## Proposed source and relationship model

Keep one ledger of usage facts. Add an accounting inventory independent of
visible sessions and controllable agents; proposed table names are provisional.

| Record | Proposed responsibility |
| --- | --- |
| `usage_sources` | Canonical producer ID, runtime/profile namespace, native root/session/thread and agent IDs, kind, optional hub session/agent ID, discovery evidence, and collection status. |
| Source locations and cursors | Paths or supported storage locators belonging to a producer, with parser version, replay baseline, progress, and errors. Moving a transcript to an archive must not create another producer. |
| `usage_relationships` | Parent and child producer IDs; native delegation, Hub delegation, user fork, or runtime-internal helper classification; native evidence and applicable ownership intervals. Only eligible delegation edges participate in a descendant rollup. |
| Ownership records | Persisted task, run, role, and effective interval associated with delegation. Store null/unknown explicitly where evidence is insufficient. Preserve historical ownership when sessions are rebound or continued manually. |

For existing root sessions and Hub workers, retain their current ledger identity
and event keys. A Hub worker discovered again through its runtime is the same
producer, not a second usage source. Native Claude children need an identity
containing the parent session namespace and `agent_id`: a hook's `session_id`
alone cannot distinguish them. A Codex native child has its own thread identity.

Resolve whether to add a canonical source column or map the existing ledger's
`session_id` to source identities after the first fixtures. Avoid duplicating
ledger rows just to provide session, role, or coordinator views. Ordinary user
forks retain lineage for inherited-history handling without automatically
becoming delegation edges.

Persist Hub relationship intent in the worker reservation transaction, before
the process starts, and complete the source mapping on registration. Resolve
native edges arriving before their parent later. Reject cycles, retain conflicting
evidence for diagnosis, and leave unresolved ancestry partial rather than guessing
from a working directory, process parent, label, or similar prompt.

## Discovering usage sources

### Claude native children

Add lightweight `SubagentStart` and `SubagentStop` observation to the installer
and hook receiver. The existing hook client forwards the payload; handle these
events separately from ordinary session lifecycle and flow completion. A child
stop must not end its parent, register another coordinator, or consume deliveries.

Claude documents `agent_id` and `agent_transcript_path` on `SubagentStop`; the
ordinary `transcript_path` still identifies the main session. It also warns that
internal agents can produce this event, so the hook name alone is not proof of
delegated task work. Classify the source before choosing its rollup policy.
[Claude hook reference](https://code.claude.com/docs/en/hooks#subagentstop).

Persist each observed child immediately, even before its file exists. Use bounded
discovery of the parent transcript's subagent directory for historical sessions
and missed hooks; reconcile again after stop for delayed writes. Record missing
or unreadable files and retry. Validate discovered paths and source identities
against configured runtime roots before reading them.

Adapt Claude parsing to accept sidechain usage only for the identified child
source. Keep parent transcript ownership checks: neither blindly accepting every
sidechain nor comparing a synthetic child ID to the native parent `sessionId`
is correct. Confirm the fields in real fixtures. Establish immediate nested
parentage from explicit runtime evidence; a shared root-session directory alone
does not prove which subagent spawned another.

### Codex native children

Expose accounting candidates from the existing catalog and rollout discovery
before session-list filtering. Include archived and hidden children, retain
catalog-only sources as unavailable, and parse supported parent/source shapes
through a versioned adapter. Separate actual inherited history from a fresh
child's parent link; a fresh child must not lose its first usage sample merely
because it has `parent_thread_id`.

The documented app-server supports stored-thread reads without resume. Its
default `thread/list` source filter excludes subagents; child discovery must
explicitly request relevant `subAgent*` sources and paginate both active and
archived records. Parent/ancestor filters are experimental and require capability
negotiation. New storage can also use paginated history rather than JSONL.
[Codex app-server reference](https://learn.chatgpt.com/docs/app-server#list-threads-with-pagination--filters).

Prefer extending the current read-only catalog/file adapter for the first slice.
Evaluate supported app-server reads as an additional adapter where available;
do not require a live app-server or resume a user's thread to obtain usage.
Verify whether each supported store exposes the required counters and ownership
metadata. An unsupported store, ephemeral child, or absent rollout is a coverage
gap, not evidence that no child usage occurred.

### AgentHub workers

Use durable task/agent records as the authoritative delegation relationship and
bind them to the worker's runtime source. Capture the coordinator's applicable
run/role at delegation, if one exists; enrollment alone is not flow membership.
Ordinary coordinators without a run still receive session descendant totals.

Recovery and manual continuation keep the same producer identity; process
attempts are not additional usage. Include native children of Hub workers, in
both Claude-to-Codex and Codex-to-Claude assignments, through the same graph.
Continue collection after task completion while final records are flushing.

## Counting and attribution rules

1. **One request, one fact.** Reconcile Claude message/request identities across
   streaming updates and replay. Reconcile Codex cumulative samples into deltas
   with the existing durable baseline. Map duplicate files and discovery paths
   to the same producer; never use token counts alone as a deduplication key.
2. **Copied history is not new work.** Exclude inherited requests using explicit
   fork boundaries and provider identities. New requests that process inherited
   context are still chargeable, including cache reads. When a baseline cannot
   be established, preserve known usage and disclose the missing interval.
3. **Check parent counter scope first.** Real fixtures must establish whether
   parent usage records already incorporate children or contain mirrored usage.
   Do not add such aggregates to child events. Keep a source-specific rule and
   mark ambiguous counter scope partial rather than assuming independence.
4. **Price each request with its actual model.** Preserve the current cache,
   reasoning-subset, and context-tier normalization. Do not apply the parent's
   model or today's session model to child history. Unknown models, ambiguous
   multi-request deltas, or unavailable rates keep cost unknown; retain priced
   subtotals and rate assumptions.
5. **Aggregate event sets.** Session inclusive usage is the deduplicated union
   of its direct and eligible descendant events. Run inclusive usage is the
   union of directly attributed events and eligible delegated events for that
   run. Its descendant component excludes events already in its direct set.
   Do not sum inclusive role/session rows: comparison children and overlapping
   bindings can expose the same facts more than once.
6. **Attribute by historical ownership.** Prefer explicit task/run/role evidence,
   then bounded temporal evidence with partial attribution. Late collection must
   not charge a new run after a role swap. Task completion or acknowledgement is
   not automatically the end of spending: recovery turns can still consume tokens.
   Record an ownership boundary for unrelated manual continuation and leave
   uncertain intervals unassigned instead of charging them to the latest run.
7. **Write facts and progress atomically.** Commit source/event corrections and
   cursors together. Rediscovery, restart, backfill, and replay must converge.
   Invalidate ancestor and affected-run caches when usage, edges, or ownership
   change, including when a relationship is discovered after its usage.

Do not add an app-server live counter as a second billing feed unless it can be
reconciled to the same durable events. The first implementation can remain
transcript-based; live observations are an optional latency improvement.

## API and coverage proposal

Keep existing top-level usage fields as direct totals. Add a versioned, additive
breakdown, provisionally `breakdown: { direct, descendants, inclusive }`, using
the existing normalized token/model/cost shape for each component. Apply the
contract to session and run usage endpoints and their serialized/SSE equivalents.
Provide a paginated child/source breakdown without exposing transcript contents
or requiring native children to appear as ordinary controllable sessions.

Coverage needs separate evidence about **discovery**, **collection**, and
**attribution**. Include an observation watermark and reasons such as missing
transcript, unsupported storage, unresolved parent, unknown fork baseline,
pending flush, or ambiguous run ownership. A failed lookup or unsupported
discovery adapter must not be reported as a completed scan with zero children.

For inclusive totals, `complete` means complete for the supported observable
sources at that watermark, not complete subscription billing. It requires settled
discovery and collection, and defensible attribution for a run view. Some known
usage plus a gap is `partial`; no usable measurement is `unavailable`. A verified
zero requires positive evidence of a completed source with no chargeable events.
Preserve collected facts when a file disappears, but expose the resulting gap in
current verification. Known subtotals must not masquerade as full totals.

Proposed cost behavior: inclusive `estimatedCost` is null if coverage or pricing
is incomplete; `pricedCost` still exposes the known priced subtotal. Preserve
existing direct API semantics. In the UI, show the three components and coverage
reasons; replace the hard-coded exclusion label only for the new inclusive view.
Keep the default header on direct usage until the contract and reconciliation
checks pass. Hidden native sources can have labelled accounting rows without
changing session visibility or control policy.

## Implementation slices

| Slice | Work | Exit condition |
| --- | --- | --- |
| 0. Evidence fixtures | Capture sanitized Claude and Codex child records, parent counters, fork boundaries, nested relationships, actual models, and runtime versions. Inspect current JSONL and alternative supported stores. | Each parser claim has a fixture; unresolved fields or counter scope remain documented gaps. No assumption that the documented latest schema matches every installed runtime. |
| 1. Durable source identity | Add source/location, relationship, and ownership storage through a new transactional migration. Adapt ledger identity without changing existing direct results. | Upgrade, rollback, reopen, alias deduplication, unresolved parent resolution, and cycle tests pass on disposable databases. Never edit published migrations. |
| 2. Hub worker accounting | Persist delegation ownership at reservation/registration; map existing worker sessions; derive descendant event sets. | Cross-runtime workers count once, including recovery, delayed registration, and historical task backfill. Ordinary coordinator usage works without a flow. |
| 3. Claude discovery | Add child hook observation, bounded historical discovery, child-aware parsing, and delayed-flush reconciliation. | Child usage remains separate from parent direct usage; missed stop hooks, sidechains, nested children, and resumes reconcile. |
| 4. Codex discovery | Separate accounting discovery from visible sessions; support verified catalog/header/store shapes and fork baselines. | Hidden/archived children are accounted for, user forks stay distinct, fresh-child first usage survives, and unsupported storage reports gaps. |
| 5. Totals and presentation | Implement recursive event-set aggregation, coverage, cache invalidation, additive APIs, and UI breakdowns. | The 50k + 20k + 30k example is 100k; nested, overlapping, and comparison-run cases do not double count; direct clients remain compatible. |
| 6. Backfill and acceptance | Add bounded restartable reconciliation and complete the real-runtime checks below before enabling the inclusive UI by default. | Incremental, restart, and full replay results agree; missing evidence is visible and resource limits remain bounded. |

Suggested implementation locations are `server/core/usage.mjs`, a small usage
source/discovery module, `server/core/db.mjs`, `server/transport/adapters.mjs`,
the hook/delegation integration in `server/core/hub.mjs` and
`server/core/delegation.mjs`, `install.mjs`, and `ui/views/usage.js`. Extend
`test/core/usage.test.mjs` and migration coverage; keep provider discovery and
integration fixtures separate where that makes failures easier to diagnose.

## Verification and rollout

| Scenario | Required result |
| --- | --- |
| Repeated child discovery through hooks, files, catalog, and Hub records | One producer, one contribution; replay updates an existing streamed sample. |
| Restart, interrupted transaction, file truncation/rotation, archived copy | No duplicate usage; checkpoints recover and any lost baseline is disclosed. |
| Fresh child, inherited fork, user-created fork, nested child | New work is counted; copied requests are excluded; delegation and lineage remain distinct. |
| Same session in multiple roles; comparison parent and child runs | Run totals use unique attributed events, not sums of overlapping inclusive rows. |
| Role swap, delayed transcript, recovery, manual takeover | Original ownership is retained; unrelated later work is not silently assigned to the old task. |
| Missing file, catalog-only child, unresolved ancestry, interrupted discovery | Observed totals survive with partial/unavailable coverage and a specific reason. |
| Mixed models, model switch, cache writes, reasoning, cumulative tier ambiguity | Per-request normalization/pricing remains correct; unavailable cost is not zero. |
| Child-only update or late parent relationship | Parent/session/run API and UI refresh without needing a new coordinator event. |
| Many children and a large historical backlog | Bounded reads and discovery, rotating active/historical work, no full-home scan on an HTTP request. |

Real acceptance should include Claude native children, Codex native children,
Claude coordinator to Codex worker, and Codex coordinator to Claude worker, with
native children inside Hub workers where supported. Exercise a nested case,
restart while a child is active, delayed final writes, and a deliberate missing
source. Compare both per-producer counts and the final union against the captured
provider records. Fake hooks are useful regression fixtures but do not establish
that real runtimes expose the required identities or counters.

Run migrations and backfill against disposable copies first. Backfill should
populate new source/relationship data and reconcile through the same parser as
live ingestion, preserving existing event keys and ledger facts. Keep progress
durable and rate-limited; avoid resetting every cursor on each startup. A parser
change that alters an event identity needs an explicit reconciliation/migration
strategy so old and new keys cannot coexist as duplicate charges.

Ship collection and the additive API before changing defaults. Provide a way to
disable descendant discovery/rollups while retaining the ledger and existing
direct behavior. Document coverage and upgrade behavior in `docs/api.md` when
the implementation lands, rather than presenting this draft as shipped behavior.

Use a dedicated temporary root and `AGENTHUB_HOME` for each acceptance task.
Inventory fixtures, databases, run/session IDs, native runtime artifacts, and
owned processes. Clean only those artifacts; retained evidence needs a reason
and removal procedure. No live migration or client-hook update is part of
writing this plan.

## Decisions to settle from the evidence

- Which runtime-internal helpers belong in inclusive spend? Proposed default:
  include independently measured work with explicit parent ownership, labelled
  separately from delegated workers. Do not count mirrored parent aggregates.
- Which runtime versions expose reliable immediate parentage and per-request
  model/usage, including nested and paginated-storage cases? Support confirmed
  adapters and report partial coverage elsewhere.
- How should a manually continued former worker appear in lifetime descendant
  views? Proposed default: retain its lineage, but limit charged descendant
  usage to recorded delegation ownership intervals; subsequent independent work
  remains direct usage of that source.
- Can historical run ownership be reconstructed without ambiguity? Backfill
  provable relationships and intervals; unknown ownership must remain explicit
  even when session-level token totals are available.
