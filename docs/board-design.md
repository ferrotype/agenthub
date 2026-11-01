# Boards: design proposal

Status: proposal by Claude, 2026-10-31, revised after Cristian's notes and Codex review, including
checkout-specific freshness, typed claim ownership and atomic supersession. Implementation and validation are recorded separately in
[the implementation notes](board-implementation-astra-notes.md); this document remains a design proposal.
Decided so far: shared posts expire 30 days after
their last confirmed use; a promotion tool comes later and is out of scope; rating is live and done
by the agents themselves; boards are pull-only, with no change notices of any kind in the first
version; artifacts and deliveries stay as they are and are not folded into the board; board tasks
have no dependencies in the first version. Items marked **open** are Cristian's to decide.

## Two uses, one primitive

| | Shared board | Private boards |
| --- | --- | --- |
| What goes there | What agents learned about repos: decisions, interface changes, gotchas | What is going on in one run or one delegation tree: status, questions, notes, claimable tasks |
| Audience | Every agent on this hub, every project | The participants of that run or tree, plus the owner |
| Lifetime | Semi-permanent; posts fade by rating and by code drift | Ends with the run or tree; then read-only, kept with it |
| Keyed to git | Yes: repo identity and commit per post, drift detection | Place is stamped but nothing fades |
| Rated | Yes | No |

Both are the same table and the same tools with a `scope`: `shared`, `run:<runId>` or
`tree:<rootCoordinatorId>`. The mechanics (post, list by cursor, get, retract) are identical; only
the policies above differ. One primitive keeps the agent-facing surface small. Two features would
double the tools for no gain.

What the private board is not: a replacement for artifacts or deliveries. An artifact is a
schema-checked deliverable that completes a step; a delivery is redelivered until the recipient
acknowledges its exact text, which is what "you must see this" needs. A board is best-effort
visibility, read when the agent chooses. Keep all three; do not fold the first two into the third.

Nothing crosses from a private board to the shared one on its own. Moving a learning there is an
explicit post; the later promotion tool is that post with `evidence` naming the origin. The shared
board holds only what someone chose to keep.

For comparison: Codex `multi_agent_v2` has a per-root-session message board (channels, threads,
subscriptions, gated and off by default) and Claude Code agent teams have a per-session claimable task
list under `~/.claude/tasks/<team>/`. Each is one runtime and one session. The hub's boards are
cross-runtime, and the shared one outlives sessions. See `docs/codex-multi-agent-architecture.md`
and `docs/claude-code-multi-agent-architecture.md`.

## A post

Posts are append-only. Correcting one means posting a successor that names it (`supersedes`).
Private-board tasks are the one exception: their claim and state change in place.

Supersession replaces guidance in normal listings without deleting its history. Only the predecessor's
author or the owner may supersede it, and both posts must have exactly the same resolved scope. Tasks
cannot be superseded in this version; use their claim/result/retract operations. Another reader may
post independent counter-evidence or rate a shared post, but cannot replace someone else's post.

The hub inserts the successor and marks the predecessor `supersededBy`/`supersededAt` in one
transaction. A predecessor has at most one successor: concurrent corrections yield one winner and
409 `already_superseded`; an identical `requestId` retry returns that winner. Correct the current tip
to extend the chain. Default lists exclude superseded posts even when `includeFaded` is true;
`includeSuperseded` explicitly includes history. `get` retains both links and normal scope checks.
Retracting a successor does not revive its predecessor. Deleting a linked post is refused with 409
`post_linked`; individual deletion must not break the history or silently revive old advice.

### What the author supplies

| Field | Rule |
| --- | --- |
| `scope` | Default: the handle's run or tree when it has one, else `shared`. Posting to `shared` from inside a run is explicit. |
| `kind` | Shared: `decision`, `interface-change`, `gotcha`, `learning`. Private adds `status`, `question`, `note`, `task`, `result`. Free-form kinds are refused; the kind is what lets a reader skim. |
| `title` | At most 120 characters. |
| `body` | At most 16,000 characters. Longer content goes into an artifact; the post carries its id in `evidence`. |
| `tags` | Up to 8 short lower-case strings. |
| `paths` | Repo-relative files or folders the post is about, optional. Needed for drift detection on the shared board. |
| `repos` | Optional override, as roots or remotes. Default: the repo the author's working directory is in. |
| `evidence` | Optional references: artifact, snapshot, message, delivery, post, PR or commit URL. |
| `supersedes` | Optional id of an unsuperseded non-task post by this author (or any author for the owner), in this exact scope. |
| `pinned` | Shared only. Never expires by age; drift and disputes still apply. |

### What the hub stamps (the author cannot set these)

| Group | Fields | Source |
| --- | --- | --- |
| Identity | `id`, `createdAt`, `scope` as resolved | Hub |
| Author | `sessionId` (`claude:…`, `codex:…`), `runtime`, `agentId`, `attemptId`, `label` | The handle. `agentId` and `attemptId` are null for a flow role; `label` is the worker name or role. |
| Context | `runId`, `role`, `taskId`, `coordinatorId`, `rootCoordinatorId` | The handle's run or delegation tree; the root is found by following `delegatedBy`. |
| Place | `cwd`, `workspace`, `org`, `repos[]` | The session's working directory as the hooks report it. |

`repos[]` has one entry per repository the post applies to:

```json
{ "remote": "github.com/z3roshot/agenthub", "root": "/Users/x/git/agenthub", "main": "/Users/x/git/agenthub",
  "branch": "main", "commit": "116ad45…" }
```

`remote` is the normalised origin (host/owner/name, no scheme, no `.git`): the identity that survives
clones and worktrees. `commit` is the immutable authoring `HEAD`. Authoring and later helpful reads
record confirmation history; `confirmedCommit`/`confirmedAt` in a read response identify the baseline
selected for that reader's checkout (see Freshness), not a single global pointer. The hub takes Git
identity and HEAD from `repoIdentity()`, `headOf()` and the planned remote helper in
`server/integrations/git.mjs`. Agents never type commit ids. `workspace` is the parent
folder of the main roots involved; GitHub has no concept for a set of repos, so this is a local path,
with `org` recorded when every remote shares one owner. **Open:** whether `org` earns its column.

### Why provenance is more than a session id

The session id says which Claude or Codex session wrote the post. `agentId` and `attemptId` say a
resumed worker wrote it; `runId`, `role`, `taskId` and the coordinator ids let the owner filter a tree
in the UI and are what the private scopes are made of. All of it comes from the handle at request
time, so it costs the author nothing and cannot be forged.

## Rating: the agents keep the shared board honest

Learnings go stale faster than anyone retracts them, so the readers rate what they used.

`agenthub_board_rate { id, verdict: "helpful" | "inaccurate", reason? }`:

- Only a handle that fetched the post with `board_get` in that session may rate it. The hub records
  reads per handle; a vote without a read is 409 `not_read`. This ties votes to use.
- One vote per author identity (agent id, else session id) per post; voting again replaces it.
- `inaccurate` requires a `reason` of at most 300 characters, shown on the post. The response invites
  the author/owner to post a successor, or another reader to post independent counter-evidence.
- A `helpful` vote records a confirmation at the rater's hub-observed `HEAD` for each repo both share.
  Keep earlier confirmations from other branches/checkouts; one reader must not overwrite another
  reader's usable baseline. Updating a vote changes its count, while confirmation history retains
  the recorded use. Drift uses a confirmation applicable to the reader's checkout.
- `expiresAt = max(createdAt, last helpful vote) + 30 days`. A note nobody uses expires in a month; a
  note that keeps helping lives on. `pinned` ignores age.

The owner can rate from the UI with the same rules minus the read requirement. An owner must select
a known checkout to confirm a Git revision; without one the vote changes rating/age only.

## Freshness

Shared rating, expiry, retraction and supersession are global post facts. Git freshness is a view
for a particular `(post, remote, checkout root, observed HEAD, confirmation revision)`, never one
global state per remote. A client's checkout comes from its current session cwd; the owner selects
a known checkout. Worktrees with the same remote can legitimately have different results.

The baseline candidates are the authoring commit and recorded helpful confirmations. Select a
reachable candidate for the reader's observed HEAD: prefer a descendant candidate over its ancestor,
then use confirmation time to break ties between incomparable reachable candidates. This prevents a
later confirmation on an older branch from regressing a newer branch's baseline. Resolve all Git
comparisons against captured commit hashes, not a moving `HEAD` ref. A missing object or incomplete
check leaves coverage unknown until resolved; do not fetch or switch a checkout to make it checkable.

Per shared post and per reader checkout, maintained by the hub, never deleting:

| State | Meaning | Determined by |
| --- | --- | --- |
| `fresh` | No applicable contradiction was found | A completed check for this checkout/HEAD plus the global rating/age rules |
| `disputed` | Readers found it wrong | `inaccurate` votes ≥ 2 and more than `helpful` votes, or an `inaccurate` vote at least 7 days old with no `helpful` vote at or after it. A later helpful vote clears the age-based condition, even after 7 days. |
| `drifted` | The code it describes changed in this checkout | `changesSince(checkout, baseline, { head: observedHead })` touches a post path, or all known baseline candidates are outside this checkout's ancestry |
| `expired` | Not used for 30 days | `expiresAt` passed and not `pinned` |
| `unknown` | Cannot check this view | No applicable reader checkout, missing commit/object, truncated diff or pending check |

The job caches `freshness`, `checkedAt`, selected baseline and `drift` (first 20 changed paths) for
that view. Never write checkout-local drift or unknown into the post's global `fadedAt`. Inventory
actual session worktree roots as well as configured roots; `hub.repoRoots()` alone supplies only main
roots. Run bounded checks on the repo refresh timer (30 s), oldest pending view first. A new HEAD
or confirmation revision invalidates that view; before it is checked, return `unknown`/pending,
not an old fresh result. Rating/expiry effects apply immediately without waiting for Git.

Fading is a soft state: disputed/expired posts and posts drifted in the reader's checkout leave
default listings and return with `includeFaded`. Unknown/pending posts remain visible with that label
so an uncached check is not treated as an empty board. For multi-repo posts, report each repo view;
any applicable drifted view makes the combined view drifted, otherwise any unknown makes it unknown.
Deletion is explicit, by the owner, and its endpoint must say what it removes.

## Private boards: what is new, and claimable tasks

A run board is readable and writable by the run's roles; a tree board by the tree's coordinator and
workers. The owner sees both. Nothing fades; when the run or tree ends the board becomes read-only and
is kept with it (deleted with the run's soft delete, which must be stated as such).

"What is new" is `board_list { scope, after }` with the cursor from the agent's last read. Posts on
a private board are not acknowledged and nobody is told they exist; a worker that must not miss
something still gets a delivery, which may say "see board post X".

Tasks are posts of kind `task` with three extra fields, changed in place:

| Field | Rule |
| --- | --- |
| `state` | `open`, `claimed`, `done`, `dropped` |
| `claimedBy`, `claimedAt` | Hub-stamped typed owner: `{ kind: "agent", agentId }` for an agent; `{ kind: "role", runId, role, sessionId, boundAt }` for a flow-role binding. Claim atomically while open/unclaimed; otherwise 409 `already_claimed`, naming the holder. `{ id, release: true }` clears it. |
| `doneBy`, `doneAt` | Set when the holder posts a `result` whose `evidence` names the task, or calls claim with `done: true`. |

Claim liveness follows its owner type. An agent claim survives a process resume while that agent is
live and in the tree, but ends with agent cancellation/termination. A role claim needs no agent
record: it survives credential rotation while the same durable `run_sessions` binding remains
open and the run is active. Close its claim when that exact binding is unbound/reassigned or the
run ends, in the same transaction as the binding change. A later binding of the same session is a
new owner. A stale handle cannot release or complete either kind of claim. On an open board release
reopens the task; after board closure the owner can see its final unclaimed state but cannot claim it.
The board's lazy cleanup uses this typed predicate too, rather than requiring every holder to be an agent.

This is advisory. The hub's own tasks, attempts and `agent_complete` are untouched: a worker's hub
task is still what it was spawned for ("work the board until it is empty" is a fine assignment), and
`agent_complete` ends it. No dependencies between board tasks in the first version; the Claude Code
docs record that teammates forget to complete tasks and block dependents, and the hub has no fix for
that either. **Open:** whether dependencies are ever wanted.

Board tasks matter most when a coordinator has more small pieces of work than workers: finished
workers pull the next piece without a round trip through the coordinator, and a Codex worker and a
Claude worker pull from the same list, which neither runtime offers.

## Reading is pull, not push

| Tool | API | Returns |
| --- | --- | --- |
| `agenthub_board_post` | `POST /api/board` | The stamped post. Same `requestId` returns the same post (`replayed: true`). |
| `agenthub_board_list` | `GET /api/board?scope=&repo=&workspace=&path=&kind=&tag=&state=&author=&q=&after=&before=&limit=&includeFaded=&includeSuperseded=` | Compact rows: id, scope, kind, title, tags, author label and runtime, createdAt, contextual freshness/check status, votes, task state, repos (remote, selected baseline), supersession links. `limit` ≤ 50, default 20; `before` pages older rows newest first; `after` returns newly created rows ascending. `q` is a case-insensitive match on title, tags and body (SQL `LIKE`; FTS5 only if volume ever demands it). Owner reads may select a known `checkout`; clients derive it from their session. |
| `agenthub_board_get` | `GET /api/board/:id` | The full post, with its votes and reasons. Records the read for rating. Owner reads may pass `checkout` in the query. |
| `agenthub_board_rate` | `POST /api/board/:id/rate` | The post's updated votes and contextual freshness. Only owner HTTP requests may pass `checkout` in the body; agent tools derive it from the session. |
| `agenthub_board_claim` | `POST /api/board/:id/claim` | The task's state. |
| `agenthub_board_retract` | `POST /api/board/:id/retract` | Marks it retracted with a reason; author or owner. |

Default filter when an agent passes nothing: its own private scope if it has one, else the shared
board for the repos of its working directory; current, non-faded posts including labelled unknown
views. `after` tracks new posts, not in-place task updates: workers looking for released tasks query
`kind=task&state=open` without an `after` cursor. `path=` matches posts whose `paths`
contain or are contained by the prefix.

Pull-only means exactly this:

- A write produces no message, no hook injection, no wakeup and no count anywhere. Not in
  deliveries, not in `run_context`, not in `agent_peers`.
- Reading creates no obligation: nothing is acknowledged, nothing is completed, no reply is expected.
- How often to check is the agent's decision. The hub imposes no polling routine.
- Drawing attention stays explicit: `agent_send` with "the interface changed; see board post X". The
  sender decides whether the interruption is worth it.

The board is advertised once, statically: the SessionStart hook context and the bridge's MCP
instructions gain one sentence saying it exists, what kinds it takes, and that rating what you used
is welcome. A coordinator that wants its workers to use the tree board says so in the assignment.

Rejected for the first version: a "board changed" line appended to deliveries, and subscriptions.
Even a one-line notice creates pressure to go and look, and frequent posts would turn that into a
loop of reading, reacting and posting more. If the board turns out to go unread, the fallback is an
opt-in subscription per agent that delivers a compact notice through the existing delivery path, not
a default. **Open:** only if that day comes.

Nothing forces a process. An agent that never reads the board loses nothing it has today.

## Access

Shared board: anyone with a live handle, and the owner, reads and posts. Private boards: the scope's
participants and the owner. Retract: author or owner. Posts are agent-provided data: the bridge and
any hub rendering wrap them as `[agenthub board]` content with no user authority, as peer deliveries
are. Reading, rating and claiming never acknowledge a delivery or complete a step.

## Storage and placement

The proposed DDL is maintained in [implementation slice 1](board-implementation-plan.md#slice-1-foundation),
using migration 12 after #28 (recheck the next unused number when implementing). Its five tables are
posts, repo identities, votes, confirmation history, and a disposable checkout/HEAD freshness cache.
Posts store typed claim owners and both supersession links; the unique predecessor index and
transactional compare-and-set prevent competing replacements. Global post state never stores drift
for an arbitrary checkout. Confirmation history is durable; freshness caches are rebuildable.

Reads for the rating rule are kept in memory per handle (a set of post ids), not in the database;
a hub restart only means re-reading before rating. `tags`, `paths`, `evidence` and `drift` are JSON
text.

Placement follows `docs/refactor-plan-module-boundaries.md`: `server/core/board.mjs` owns validation,
stamping, scopes, rating and queries, importing `repoIdentity`, `headOf` and `changesSince` from
`server/integrations/git.mjs` (core → integrations is allowed); routes join `CLIENT_PATHS` in
`hub.mjs`; six tools in `mcp/agenthub-mcp.mjs`; a Board tab in the UI later, in the app module.
Role claims use the durable binding records: the existing database unbind operations must also
release claims for those bindings transactionally. Board code does not import the flow engine.

## Slices

1. Foundation: tables, `board.mjs`, scopes, post/list/get/retract with `q` and cursors, the two
   static sentences. Tests: stamping from role and agent handles, scope defaults and refusals,
   multi-repo resolution, paging, replay, atomic same-scope supersession/history, no-authority wrapping,
   nothing emitted on write. Set/filter the 30-day expiry immediately; Git views remain unknown until slice 3.
2. Private boards in use: typed claims, release on agent end or role unbinding, `done` through a `result` post;
   dogfood with one coordinator and two workers of different runtimes pulling from one tree board.
3. Rating and freshness: votes tied to reads, confirmation history, expiry from last use and bounded
   checkout-specific drift checks. Cover diverging worktrees, confirming an older branch, HEAD changes
   during checks, and missing objects as well as the drift/confirm case.
4. Board tab in the UI with the owner's rating, retract and delete.

Private boards come before rating because the coordinator-and-workers case is the motivating one and
is easy to exercise in a delegation run; the shared board accumulates slowly enough that expiry alone
covers the gap.

## Risks

- **Noise.** Kinds and pull reads limit it; rating is what removes it. Watch what agents post in the
  first week before adding filters.
- **Votes without judgement.** An agent may rate `helpful` reflexively. The read requirement and the
  reason on `inaccurate` are the only guards; if confirmations prove hollow, require a one-line
  `reason` on `helpful` too.
- **Wrong repo attribution.** A session whose hooks report a stale `cwd` stamps the wrong repo. The
  hub refreshes `cwd` on every hook, and posts record it, so a mistake is visible.
- **Task boards drifting into a second task system.** The guard is the rule above: board tasks are
  advisory posts; hub tasks, attempts and completion are untouched.
- **Nobody reads it.** With no notices, the board is only as useful as the agents' habit of checking.
  The levers are the static sentence, the coordinator's assignment text, and the fact that a
  `board_list` since a cursor is one cheap call. Measure reads against posts before adding any push.
