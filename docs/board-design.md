# Boards: design proposal

Status: proposal by Claude, 2026-10-31, revised the same day after Cristian's notes and the Codex
review he shared. Nothing here is implemented. Decided so far: shared posts expire 30 days after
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
| `supersedes` | Optional id of the post this one replaces. |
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
  "branch": "main", "commit": "116ad45…", "confirmedCommit": "116ad45…", "confirmedAt": 1793440000000 }
```

`remote` is the normalised origin (host/owner/name, no scheme, no `.git`): the identity that survives
clones and worktrees. `commit` is `HEAD` when the post was made; `confirmedCommit` moves forward when
a later reader confirms the post (see Rating). The hub takes these from `repoIdentity()` and
`headOf()` in `server/integrations/git.mjs`. Agents never type commit ids. `workspace` is the parent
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
  the rater to post a successor with `supersedes`.
- A `helpful` vote is a confirmation at the rater's `HEAD`: for each repo both share, the post's
  `confirmedCommit` and `confirmedAt` move to the rater's commit and time. Drift is measured from the
  last confirmation, not from the original post, so a note that keeps being confirmed never drifts.
- `expiresAt = max(createdAt, last helpful vote) + 30 days`. A note nobody uses expires in a month; a
  note that keeps helping lives on. `pinned` ignores age.

The owner can rate from the UI with the same rules minus the read requirement.

## Freshness

Per shared post and per repo entry, maintained by the hub, never deleting:

| State | Meaning | Determined by |
| --- | --- | --- |
| `fresh` | Nothing contradicts it | Default |
| `disputed` | Readers found it wrong | `inaccurate` votes ≥ 2 and more than `helpful` votes, or one `inaccurate` and no `helpful` within 7 days of it. **Open:** these thresholds. |
| `drifted` | The code it describes changed | `changesSince(root, confirmedCommit)` touches one of the post's `paths`, or `confirmedCommit` is no longer reachable from the checkout's `HEAD` |
| `expired` | Not used for 30 days | `expiresAt` passed and not `pinned` |
| `unknown` | Cannot check | No checkout of that remote is known to the hub |

Fields the job writes: `freshness`, `checkedAt`, `drift` (changed paths, first 20), `fadedAt`. The
drift check runs on the repo refresh timer in `hub.mjs` (30 s), one repo per tick, oldest
`checkedAt` first, a few dozen git calls per tick at most. Rating effects apply immediately.

Fading is a soft state: faded posts leave default listings and come back with `includeFaded`.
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
| `claimedBy`, `claimedAt` | Set by `agenthub_board_claim { id }`: one atomic update that succeeds only while `claimedBy` is null (409 `already_claimed` otherwise, naming the holder). `{ id, release: true }` clears it; the hub also clears it when the holding agent ends or is cancelled. |
| `doneBy`, `doneAt` | Set when the holder posts a `result` whose `evidence` names the task, or calls claim with `done: true`. |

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
| `agenthub_board_list` | `GET /api/board?scope=&repo=&workspace=&path=&kind=&tag=&state=&author=&q=&after=&limit=&includeFaded=` | Compact rows: id, scope, kind, title, tags, author label and runtime, createdAt, freshness, votes, task state, repos (remote, confirmedCommit). `limit` ≤ 50, default 20, newest first; `after` is a cursor. `q` is a case-insensitive match on title, tags and body (SQL `LIKE`; FTS5 only if volume ever demands it). |
| `agenthub_board_get` | `GET /api/board/:id` | The full post, with its votes and reasons. Records the read for rating. |
| `agenthub_board_rate` | `POST /api/board/:id/rate` | The post's updated votes and freshness. |
| `agenthub_board_claim` | `POST /api/board/:id/claim` | The task's state. |
| `agenthub_board_retract` | `POST /api/board/:id/retract` | Marks it retracted with a reason; author or owner. |

Default filter when an agent passes nothing: its own private scope if it has one, else the shared
board for the repos of its working directory; fresh posts only. `path=` matches posts whose `paths`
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

Migration 11, three tables:

```sql
CREATE TABLE board_posts (
  id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, request_id TEXT,
  scope TEXT NOT NULL, scope_id TEXT,                 -- 'shared' | 'run' | 'tree', and the run or root coordinator id
  kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, tags TEXT, paths TEXT, evidence TEXT,
  supersedes TEXT REFERENCES board_posts(id), pinned INTEGER NOT NULL DEFAULT 0,
  session_id TEXT NOT NULL, runtime TEXT NOT NULL, agent_id TEXT, attempt_id TEXT, label TEXT,
  run_id TEXT, role TEXT, task_id TEXT, coordinator_id TEXT, root_coordinator_id TEXT,
  cwd TEXT, workspace TEXT, org TEXT,
  state TEXT, claimed_by TEXT, claimed_at INTEGER, done_by TEXT, done_at INTEGER,   -- tasks only
  helpful INTEGER NOT NULL DEFAULT 0, inaccurate INTEGER NOT NULL DEFAULT 0, expires_at INTEGER,
  freshness TEXT NOT NULL DEFAULT 'fresh', checked_at INTEGER, drift TEXT, faded_at INTEGER,
  retracted_at INTEGER, retracted_by TEXT, retract_reason TEXT);
CREATE TABLE board_post_repos (
  post_id TEXT NOT NULL REFERENCES board_posts(id), remote TEXT NOT NULL, root TEXT, main TEXT, branch TEXT,
  commit_id TEXT, confirmed_commit TEXT, confirmed_at INTEGER,
  freshness TEXT NOT NULL DEFAULT 'fresh', checked_at INTEGER, PRIMARY KEY (post_id, remote));
CREATE TABLE board_votes (
  post_id TEXT NOT NULL REFERENCES board_posts(id), voter TEXT NOT NULL,        -- agent id, else session id
  verdict TEXT NOT NULL, reason TEXT, commit_id TEXT, at INTEGER NOT NULL, PRIMARY KEY (post_id, voter));
CREATE INDEX board_scope ON board_posts(scope, scope_id, created_at);
CREATE INDEX board_repo_remote ON board_post_repos(remote, post_id);
```

Reads for the rating rule are kept in memory per handle (a set of post ids), not in the database;
a hub restart only means re-reading before rating. `tags`, `paths`, `evidence` and `drift` are JSON
text.

Placement follows `docs/refactor-plan-module-boundaries.md`: `server/core/board.mjs` owns validation,
stamping, scopes, rating and queries, importing `repoIdentity`, `headOf` and `changesSince` from
`server/integrations/git.mjs` (core → integrations is allowed); routes join `CLIENT_PATHS` in
`hub.mjs`; six tools in `mcp/agenthub-mcp.mjs`; a Board tab in the UI later, in the app module.
Flows need nothing; the run scope only reads the handle's `runId`.

## Slices

1. Foundation: tables, `board.mjs`, scopes, post/list/get/retract with `q` and cursors, the two
   static sentences. Tests: stamping from role and agent handles, scope defaults and refusals,
   multi-repo resolution, paging, replay, no-authority wrapping, nothing emitted on write.
2. Private boards in use: tasks with `claim`, release on agent end, `done` through a `result` post;
   dogfood with one coordinator and two workers of different runtimes pulling from one tree board.
3. Rating and freshness: votes tied to reads, confirmation moving the drift baseline, expiry from last
   use, the drift job; a test that commits over a post's path and sees `drifted`, then confirms and
   sees `fresh`. The 30-day expiry is the backstop until this lands.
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
