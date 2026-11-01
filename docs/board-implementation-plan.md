# Implementation plan: boards

Status: Draft by an Opus subagent for Claude's design in docs/board-design.md, 2026-10-31.
Updated after Codex review with checkout-specific freshness, typed claim ownership and atomic
supersession. This remains a proposal; the acceptance cases below are implementation requirements,
not claims that a requirement passed merely because it appears in the plan.

Implementation status: slices 1–4 are implemented in PR #30. See the
[review and validation notes](board-implementation-astra-notes.md) for observed results and limits.

Written against pull request 28 at eedbdad, on top of `origin/main` 51f593f; line references are to eedbdad. It changes
no runtime behaviour. Where the code forces a shape other than the design's, the slice names the mismatch (M1-M18).

## Initial design mismatches and their implementation resolutions

1. **Migration number.** Migration 11 exists already (`dropped_at`, `server/core/db.mjs:170-175`), `SCHEMA_VERSION` is
   11 (`db.mjs:177`), and PR 28 adds none. The design's "Migration 11" has to be migration 12.
2. **Principals carry less than the stamp needs.** Role: `{ handleId, runId, role, sessionId, generation, run }`;
   agent: `{ handleId, agentId, attemptId, sessionId, agent }` (`server/core/identity.mjs:268`, `:260`). Neither has
   `runtime`, `label`, `taskId`, `coordinatorId` or `cwd`. They come from `agent.runtime` or the session id prefix
   (`server/core/hub.mjs:362`), from `agent.label` (`server/core/delegation.mjs:148`, `:198`;
   `server/core/agent-bootstrap.mjs:122`) and from `hub.sessions[sid].cwd`. `Agents.taskFor` (`delegation.mjs:87`) gives
   an arbitrary task for a coordinator with concurrent workers, so only a worker's post carries a `taskId`.
3. **Boards need a handle, and every handle implies a private scope.** PR 28 lets an eligible ordinary session enroll
   with its hook ticket: hooked, MCP installed, and not a helper, flow role, launched session or worker
   (`agent-bootstrap.mjs:32-36`, `:60`). The call is `agenthub_agent_enroll` → `POST /api/mcp/agent-enroll`
   (`hub.mjs:1381`; `agent-bootstrap.mjs:80-137`). The session becomes a coordinator with an `external` attempt and an
   ordinary agent handle, so it is an agent principal whose author key is the new `agentId`. Sessions that do not enroll,
   or that lack the MCP credential, have no handle. Every handle has a run or a tree, so "else shared" reaches only the
   owner, unless a coordinator without workers counts as having no tree (slice 1 assumes it does).
4. **Depth is one, and a tree has no membership list.** PR 28 allows `AGENTHUB_AGENT_MAX_WORKERS` concurrent workers
   per coordinator (default 8; `delegation.mjs:33`, `:179-180`; `hub.mjs:68`). Workers still cannot spawn
   (`delegation.mjs:175`), so the root is `delegatedBy ?? id`. `agenthub_agent_peers` (`:738-752`) lists only the
   coordinator and the live workers that have open tasks. `send` refuses a worker whose task is closed (409
   `task_closed`, `:726-729`). A live worker whose task has completed is still in the tree by `delegatedBy`, but appears
   in neither, so the board has to define membership itself.
5. **Agent end and cancel are still not events.** `hub.emit` writes to SSE only (`hub.mjs:295-304`). PR 28's `cancel()`
   is `stop()` with a reason (`delegation.mjs:755-761`). A coordinator's `stop()` or `failAgent()` stops each live child
   through `stopChildren()` (`:906`, `:930`, `:934-939`), and reconcile does the same for orphaned workers (`:968-971`).
   Every path ends in one of three transactions: `stop()` (`:880-889`), `failAgent()` (`:914-922`), or the `ended`
   branch of `settleExit()` (`:608-618`), which applies to a worker with no open task and no pending delivery. A worker
   that exits mid-task stays live as `idle`. Flow roles have only their run status.
6. **Only the owner gets read-only access, and trees rarely end.** Ended or failed agents get 410 `agent_ended`
   (`identity.mjs:255`). Finished runs give 410 `run_ended` (`:263`), and their handles are revoked
   (`server/flows/engine.mjs:799`). A coordinator stays `idle` across exits (`delegation.mjs:611-613`), reconcile skips
   external attempts (`:976`), and a self-enrolled coordinator's SessionEnd only invalidates its ticket
   (`agent-bootstrap.mjs:40`). A tree board therefore closes only when the owner stops its root or the root fails.
7. **Soft delete does not cascade.** Run delete only sets `runs.deleted_at` (`db.mjs:564`, `hub.mjs:1505`). No agent delete.
8. **There is no remote.** `repoIdentity` returns `{ root, prefix, main, objectFormat }`
   (`server/integrations/git.mjs:430-437`), and only `defaultBranch` touches `origin` (`:55`). A repository without an
   origin has no remote, yet `board_post_repos.remote` is `NOT NULL` and part of the primary key.
9. **The drift helpers behave differently.** Without `head`, `changesSince` diffs against the working tree, so
   uncommitted edits count, and it is `--relative` to `cwd` (`git.mjs:453-461`). It rejects an unknown ref (`:402`). No
   ancestry helper exists. `hub.repos` has no remote (`hub.mjs:1044-1048`), and `refreshRepos` refreshes every root
   through `Promise.all` (`:1051-1055`), not one per tick.
10. **There is no reusable `requestId` replay.** Each table has its own unique index, lookup and insert-failure
    fallback: spawn (`db.mjs:136`, `delegation.mjs:177-178`, `:209-212`), send (`db.mjs:148`, `delegation.mjs:661`,
    `:718-719`) and artifacts (`db.mjs:80`). PR 28 adds a fourth, which keeps bootstrap receipts in `meta` keyed by
    ticket id (`agent-bootstrap.mjs:93-98`, `:134`). The design's `request_id` has no index and no author scope.
11. **The owner cannot be stamped.** The owner may post, but `session_id` and `runtime` are `NOT NULL`, and an owner
    request has no principal unless it sends a handle (`hub.mjs:1148-1150`).
12. **The cursor is ambiguous.** `after` serves both newest-first paging and "new since". `Db.messages`
    (`db.mjs:632-648`) pages by integer id, `after` ascending and `before` descending; random TEXT ids cannot be ordered.
13. **The bridge wraps nothing.** It returns response bodies verbatim (`mcp/agenthub-mcp.mjs:180`). The no-authority
    wrapper is built by the hub (`renderDelivery`, `delegation.mjs:53-57`).
14. **No text mentions boards, and the per-turn ticket is the wrong carrier.** With MCP installed, an eligible session
    gets a ticket paragraph at SessionStart and at every UserPromptSubmit, enrolled or not (`hub.mjs:793-794`,
    `:813-814`; `agent-bootstrap.mjs:32-36`, `:59-69`). Without the credential it still gets `{}`; the
    `test/core/agent-hook-recovery.test.mjs:382-385` fixture runs without one. Agent guidance is `agentCoordinationText`
    (`identity.mjs:64-71`), which connect receipts, enroll receipts and worker prompts carry. The bridge `instructions`
    are at `agenthub-mcp.mjs:199`. None of these mentions boards, and a sentence in the ticket would repeat every turn,
    against the design's "advertised once".
15. **The bridge surface is pinned in three places.** The bridge has 19 tools at `BRIDGE_VERSION` 0.5.0
    (`agenthub-mcp.mjs:24`), and `test/core/mcp.test.mjs:259-260` lists them with `deepEqual`. `OPERATIONS`
    (`identity.mjs:20-21`) gained `agent_enroll`, `agent_cancel` and `agent_peers`, but nothing for boards.
    `DELEGATION_TOOLS` (`cli/headless-grants.mjs:8-13`) is the set `status --headless` audits for unattended grants. It is
    pinned by `test/cli/headless-grants.test.mjs:41-49` and `test/cli/headless-grants-adversarial.test.mjs:102`, and
    `docs/api.md:359` and `:374` count it ("eleven"). Installed bridges are copies (`agenthub-mcp.mjs:5-7`) that need
    `agenthub mcp install` again.
16. **The expiry backstop arrives in the wrong slice.** The design calls the 30-day expiry the backstop until slice 3,
    but the slice-3 job writes `expired` and `faded_at`. Slice 1 has to set `expires_at` and filter on it in queries.
17. **Message rows supply neither place nor author.** `messages` has `session_id, run_id, run_role`, but no agent id or
    cwd (`db.mjs:36-39`; `addMessage`, `hub.mjs:459-462`). A message can still be cited as evidence (`db.messageRow`,
    `db.mjs:652`). The place comes from the session record, which every hook refreshes (`hub.mjs:376`).
18. **Nothing sets `dropped`.** The design lists it as a task state, but no tool or rule produces it.

## Shared conventions

- **Author key**: `agentId`, else `sessionId`, else `'owner'`, used for replay, votes, retraction and supersession. It
  survives a resume, which rotates handles (`delegation.mjs:1079`), but not an owner stop: re-enrolling with a fresh
  ticket gives a new `agentId` (`agent-bootstrap.mjs:119-124`; `test/core/agent-bootstrap.test.mjs:106-119`).
- **Claim owner** is separate from the author key: `{ kind: 'agent', agentId }`, or
  `{ kind: 'role', runId, role, sessionId, boundAt }` from the current open `run_sessions` binding.
  The canonical key is a JSON tuple of that type and its fields, not a delimiter-concatenated string.
  Store the typed record too. Claims survive handle rotation but not a change of binding identity.
- **Placement.** `server/core/board.mjs` imports only `./identity.mjs` (`fail`) and `../integrations/git.mjs`. Run
  status comes from `principal.run` or `db.runRow` (`db.mjs:628`), never from `hub.flows`. `hub.mjs` builds it after
  `this.agents` and `this.bootstrap` (`:177-178`) as `new Board({ db, identity, agents, session: (id) => hub.sessions[id],
  repoCheckouts, log, now })`. `repoCheckouts` is a lazy inventory of actual worktree roots from session cwd
  plus configured roots, resolved through `repoIdentity`; do not substitute `hub.repoRoots()`'s main roots.
  `test/boundaries.test.mjs` passes unchanged.
- **Errors**: `fail(status, code, msg, extra)` (`identity.mjs:30`), spread into the reply (`hub.mjs:1590`). Reused: 401
  `handle_required`, `unknown_handle`; 403 `client_scope`, `wrong_run`, `not_agent`, `attempt_superseded`, `handle_revoked`;
  410 `agent_ended`, `run_ended`; 400 `request_id`; 413 `too_large`. New: 404 `unknown_post`; 400 `scope`, `kind`, `title`,
  `body`, `tags`, `paths`, `repos`, `evidence`, `pinned`, `stamped_field`, `not_task`, `not_rated`, `verdict`, `reason`;
  403 `wrong_scope`, `not_author`, `not_holder`; 409 `board_closed`, `already_claimed`, `task_closed`, `not_read`,
  `already_superseded`, `post_linked`; 400 `supersedes` for task replacement and `checkout` for an invalid owner selection.
- **Route guard.** `boardPrincipal()` in `hub.mjs` returns `principal`, or null for the owner, and throws 401
  `handle_required` for a client without one. Board methods call `identity.revalidate(principal)` after the body is
  parsed, like `Agents.requireCurrent` (`delegation.mjs:107`); it accepts both principal kinds (`identity.mjs:244-250`).
  After asynchronous Git lookups, revalidate again and recheck scope/closure immediately before the write
  transaction; a handle revoked or a run ended during stamping must not authorize a late post or vote.
- **`CLIENT_PATHS`** (`hub.mjs:1105`) gains `|api\/board(\/[\w-]+(\/(rate|claim|retract))?)?` in slice 1. Since
  `DELETE /api/board/:id` matches it too, the slice-4 handler refuses the client itself.

## Slice 1: foundation

**Files.** New: `server/core/board.mjs`, `test/core/board.test.mjs`. Modified: `server/core/db.mjs` (migration 12,
statements, mappers), `server/integrations/git.mjs` (`remoteOf`, `normalizeRemote`), `server/core/hub.mjs` (wiring,
routes, `CLIENT_PATHS`, SessionStart sentence), `server/core/identity.mjs` (`OPERATIONS` gains `board_post`, `board_list`,
`board_get`, `board_retract`; `agentCoordinationText` gains the sentence; `PROTOCOL` unchanged), `mcp/agenthub-mcp.mjs`
(four tools, instructions, `BRIDGE_VERSION` 0.6.0), `cli/headless-grants.mjs` (`DELEGATION_TOOLS`), the three pinned
lists (`test/core/mcp.test.mjs:259-260`, `test/cli/headless-grants.test.mjs:41-49`,
`test/cli/headless-grants-adversarial.test.mjs:102`), `docs/api.md` (Board section; lines 342, 359, 374), `README.md`.

**Migration 12** below replaces the original design's schema sketch. Recheck that number before implementation.
`seq` gives an order that is never reused (M12), and `id`
becomes `UNIQUE` so `supersedes` and the foreign keys can still reference it. `author_key` and a partial unique index
provide replay (M10). `session_id` and `runtime` are nullable for owner posts (M11). The scope index orders by `seq`, and
a claim index serves release on end (M5). `remote` stays `NOT NULL`, and a repository without an origin is stored as
`local:<canonical main root>` (M8). Everything is a plain `CREATE`, so no `REBUILT_TABLES` entry is needed.

```sql
CREATE TABLE board_posts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, author_key TEXT NOT NULL,
  request_id TEXT, scope TEXT NOT NULL, scope_id TEXT,  -- 'shared' | 'run' | 'tree', and the run or root coordinator id
  kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, tags TEXT, paths TEXT, evidence TEXT,
  supersedes TEXT REFERENCES board_posts(id), superseded_by TEXT REFERENCES board_posts(id), superseded_at INTEGER,
  pinned INTEGER NOT NULL DEFAULT 0,
  session_id TEXT, runtime TEXT, agent_id TEXT, attempt_id TEXT, label TEXT,
  run_id TEXT, role TEXT, task_id TEXT, coordinator_id TEXT, root_coordinator_id TEXT, cwd TEXT, workspace TEXT, org TEXT,
  state TEXT, claimed_by TEXT, claim_owner TEXT, claimed_at INTEGER, done_by TEXT, done_owner TEXT, done_at INTEGER,
  helpful INTEGER NOT NULL DEFAULT 0, inaccurate INTEGER NOT NULL DEFAULT 0, expires_at INTEGER,
  freshness TEXT NOT NULL DEFAULT 'fresh', faded_at INTEGER, -- global rating/age only, never checkout drift
  retracted_at INTEGER, retracted_by TEXT, retract_reason TEXT);
CREATE UNIQUE INDEX board_posts_request ON board_posts(author_key, request_id) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX board_successor ON board_posts(supersedes) WHERE supersedes IS NOT NULL;
CREATE INDEX board_scope ON board_posts(scope, scope_id, seq);
CREATE INDEX board_claims ON board_posts(claimed_by) WHERE claimed_by IS NOT NULL;
CREATE TABLE board_post_repos (
  post_id TEXT NOT NULL REFERENCES board_posts(id), remote TEXT NOT NULL, root TEXT, main TEXT, branch TEXT,
  commit_id TEXT, confirmation_revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (post_id, remote));
CREATE TABLE board_votes (
  post_id TEXT NOT NULL REFERENCES board_posts(id), voter TEXT NOT NULL,        -- the author key
  verdict TEXT NOT NULL, reason TEXT, commit_id TEXT, at INTEGER NOT NULL, PRIMARY KEY (post_id, voter));
CREATE INDEX board_repo_remote ON board_post_repos(remote, post_id);
CREATE TABLE board_confirmations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, post_id TEXT NOT NULL, remote TEXT NOT NULL,
  commit_id TEXT NOT NULL, confirmer TEXT NOT NULL, confirmed_at INTEGER NOT NULL,
  FOREIGN KEY (post_id, remote) REFERENCES board_post_repos(post_id, remote));
CREATE INDEX board_confirmations_repo ON board_confirmations(post_id, remote, confirmed_at);
CREATE TABLE board_repo_checks (
  post_id TEXT NOT NULL, remote TEXT NOT NULL, checkout_root TEXT NOT NULL, head_commit TEXT NOT NULL,
  confirmation_revision INTEGER NOT NULL, baseline_commit TEXT, baseline_at INTEGER,
  freshness TEXT NOT NULL, checked_at INTEGER NOT NULL, drift TEXT, reason TEXT,
  PRIMARY KEY (post_id, remote, checkout_root, head_commit, confirmation_revision),
  FOREIGN KEY (post_id, remote) REFERENCES board_post_repos(post_id, remote));
```

`claim_owner`/`done_owner` contain the typed JSON records; `claimed_by`/`done_by` are their canonical
keys. `board_post_repos.commit_id` is immutable. Authoring seeds confirmation history when HEAD exists;
helpful confirmations append to it and increment `confirmation_revision`. Cache rows are disposable,
bounded and evictable; a missing/mismatched cache row means unknown/pending, never fresh.

**`db.mjs`.** New `this.q` statements: `bpInsert`, `bpGet`, `bpByRequest`, `bprInsert`, `bprOfPost`, `bpRetract` (the
prefixes avoid `brInsert`, already used for `blob_refs` at `db.mjs:332`). New methods: `insertBoardPost(p, repos)`
(inside the caller's `tx`), `boardPost(id)`, `boardPostByRequest(authorKey, requestId)`, `boardPostRepos(postId)`,
`retractBoardPost(id, { by, reason, at })`, and the mappers `toBoardPost(row)` and `toBoardRepo(row)`. `boardPosts(filter)`
builds its SQL the way `messages()` does: a `seq` cursor, `json_each` over `tags` and `paths`, `LIKE` for `q`, a join on
`board_post_repos` for `repo=`, a left join on `runs` that drops deleted runs, and filters on `expires_at`, `faded_at` and
`retracted_at` unless `includeFaded` is set. Independently require `superseded_by IS NULL` unless
`includeSuperseded` is set. Slice 3 joins checks for the reader's exact checkout/HEAD/revision; it does
not load a whole board and run Git per row. Unknown views remain visible with their reason.

**Supersession transaction.** Resolve and authorize the exact scope before replaying a request. For
a new request with `supersedes`, authorize reading the predecessor and require its author key to
match the caller (or owner), the same resolved scope/type/id, no previous successor, and neither post
to be a task. Insert the successor and compare-and-set the predecessor's `superseded_by`/`superseded_at`
while null, inside one transaction. A losing race rolls back the whole insert and returns 409
`already_superseded`. Request replay precedes the tip check so a committed correction can be retried.
Add `bpSupersede`; the unique `board_successor` index enforces one successor even under concurrent writes.
`get` returns both links under normal authorization. Retraction never clears them or revives a predecessor.

**`git.mjs`.** `remoteOf(cwd)` returns the origin URL or null. The pure `normalizeRemote(url)` maps `git@h:o/n.git`,
`https://h/o/n(.git)` and `ssh://git@h/o/n` to `h/o/n`.

**`board.mjs`.** Constants: `SHARED_KINDS`, `PRIVATE_KINDS`, `TITLE_MAX` 120, `BODY_MAX` 16000, `TAGS_MAX` 8, `LIST_MAX`
50, `LIST_DEFAULT` 20, `EXPIRY_MS` 30 days, `BOARD_PREFIX` `'[agenthub board]'`. `renderPost(p)` is the fixed
no-authority wrapper, modelled on `renderDelivery`. `authorOf(principal)` returns the author key and every stamped author
and context field (M2, M4). `async placeOf(principal, repos)` returns `cwd`, `workspace`, `org` and `repos[]`, built with
`repoIdentity`, `remoteOf` and `headOf`. `scopeOf`, `participant` and `closed` give the default scope, read and write
rights, and read-only state (M6). `async post(principal, body)` validates, refuses stamped fields, replays, stamps and
inserts with `expires_at = created_at + EXPIRY_MS` (M16), then returns `{ post, replayed }`. `list(principal, query)`
returns compact rows plus `notice` and `next` (a `seq`). `get(principal, id)` returns the full post with `rendered`, its
repos and its votes. `retract(principal, id, { reason })` retracts a post.

| Method | Path | Who | Errors |
| --- | --- | --- | --- |
| POST | `/api/board` | owner; client with a role or agent handle | 400 `request_id`, `scope`, `kind`, `title`, `body`, `tags`, `paths`, `repos`, `evidence`, `pinned`, `stamped_field`, `supersedes`; 413 `too_large`; 403 `wrong_run`, `not_agent`, `wrong_scope`, `not_author`; 404 `unknown_post` (supersedes); 409 `board_closed`, `already_superseded` |
| GET | `/api/board?scope&repo&workspace&path&kind&tag&state&author&q&after&before&limit&includeFaded&includeSuperseded&checkout` | same; checkout selection is owner-only | 403 `wrong_run`, `not_agent`, `wrong_scope`; `limit` clamped to 50 |
| GET | `/api/board/:id?checkout` | same; checkout selection is owner-only | 404 `unknown_post`; 403 as above |
| POST | `/api/board/:id/retract` `{ reason }` | author or owner | 404 `unknown_post`; 403 `not_author`; 400 `reason`; a repeat answers `replayed: true` |

**Scope rules.**

- Default scope: `run:<runId>` for a role; `tree:<root>` for a worker, or for a coordinator with at least one task.
- Default scope is `shared` for the owner, and for a coordinator with no tasks yet. An example is an ordinary session
  that enrolled through its ticket just to post (M3). Such a coordinator can still name `tree:<own id>` explicitly.
- Anyone may choose `shared` explicitly.
- A tree's participants are its root plus every live agent whose `delegatedBy` is the root, whether or not that agent's
  task is still open (M4).
- A role asking for `tree:` gets 403 `not_agent`. An agent asking for `run:` gets 403 `wrong_run`. Any other
  non-participant gets 403 `wrong_scope`.
- `pinned` is refused on private scopes. Private scopes accept shared kinds plus the private kinds;
  private-only kinds are refused on `shared`, matching the design's "Private adds" rule.

**Bridge tools.** Each tool takes `S.handle` and builds its schema with `obj(...)`. No `call` body may mention `runId`,
because `callTool` then adds a whoami lookup (`agenthub-mcp.mjs:178`). The four names also join `DELEGATION_TOOLS`, so
unattended workers can be granted them.
- `agenthub_board_post { handle, requestId, kind, title, body, scope?, tags?, paths?, repos?, evidence?: [{ type:
  artifact|snapshot|message|delivery|post|url, id?, url? }], supersedes?, pinned? }` → `POST /api/board`.
- `agenthub_board_list { handle, scope?, repo?, workspace?, path?, kind?, tag?, state?, author?, q?, after?, before?,
  limit? (1-50), includeFaded?, includeSuperseded? }` → `GET /api/board?…` (via `qs`).
  Client checkout context comes from the session, never a caller-supplied commit or checkout path.
- `agenthub_board_get { handle, id }` → `GET /api/board/:id`; `agenthub_board_retract { handle, id, reason }` →
  `POST /api/board/:id/retract`.

**Static sentence** naming the tools and kinds, in three places: `agentCoordinationText` (`identity.mjs:64-71`), so
connect and enroll receipts and worker prompts carry it; the bridge `instructions` (`agenthub-mcp.mjs:199`); and a
separate SessionStart line (`hub.mjs:792-800`) only when that hook carries a bootstrap ticket or the session is a flow
role or live agent. It is not appended to the ticket text, which recurs on every UserPromptSubmit (M14).

**Tests** (`test/core/board.test.mjs`) use a local copy of `hubWithCredential`/`client` (`test/core/mcp.test.mjs:30-41`),
plus `startHub` and `makeRepo` (`test/helpers.mjs`), `H.hook`, `H.api` and `outboxOf`. A coordinator enrolls through its
SessionStart ticket and `/api/mcp/agent-enroll`, as in `mcp.test.mjs:43-94`. For workers, the fake-agent BIN/ENV setup
and the `spawnWorker` helper are copied from `test/core/agents.test.mjs:21-78`, where they are module-local.

| Test | Assertion |
| --- | --- |
| migration 12 | A version-11 file built from `MIGRATION_SQL.slice(0, 11)` (as in `agent-identity-recovery.test.mjs:140-146`, with a fixture inventory) opens at `SCHEMA_VERSION` with the five tables/indexes, and its agent rows are intact; failed migration rolls back. |
| role stamping | A planner handle of a `plan-implement-review` MCP run posts and gets `scope: run:<id>`, `role: planner`, `agentId: null`, `runtime: claude`, the session's `cwd`, and `repos[0].commit` equal to the `makeRepo` checkout's `HEAD`. |
| agent stamping | After the ticket-enrolled coordinator spawns, its worker's post defaults to `tree:<C.id>` with `agentId`, `attemptId`, `label: agenthub:worker:…` and `taskId`, and `coordinatorId` and `rootCoordinatorId` are `C.id`. The coordinator's own post goes to the same scope and has no `taskId`. |
| ticket default | A session that enrolled through its ticket but has spawned nothing posts to `shared` by default, and its author key is its `agentId`. |
| stamped fields | A body carrying `runId`, `agentId`, `sessionId` or `commit` gets 400 `stamped_field`. |
| scope refusals | Role → `tree:x`: 403 `not_agent`. Agent → `run:<id>`: 403 `wrong_run`. Another tree's worker: 403 `wrong_scope`. No handle: 401 `handle_required`. `task` on `shared` or a free-form kind: 400 `kind`. `pinned` on `run:`: 400 `pinned`. An explicit `shared` from a run: 200. |
| multi-repo | `repos: [rootA, rootB]`, where B has origin `git@github.com:o/n.git`, yields `local:<rootA>` and `github.com/o/n`. `workspace` is their common parent, and `org` is set only when every remote has the same owner. `normalizeRemote` maps the ssh, https and `.git` forms alike. |
| paging | With 25 posts, the default page holds 20, newest first, with `next`. `before=next` returns the other 5. `after=<seq>` returns only newer posts, ascending. `limit=500` returns at most 50. |
| filters | `q` matches title, tag and body case-insensitively. `path=src` matches `src/a.js` and `src`, not `srcx`. `kind` and `tag` narrow the list. Posts of a deleted run vanish. |
| replay | The same `requestId` twice, in parallel too, gives one row, the same `id` and `replayed: true`. |
| supersession | A correction atomically hides its predecessor from default and `includeFaded` lists; `get` and `includeSuperseded` retain both links/history. A correction of the tip extends the chain. |
| supersession authorization/race | Another author, cross-scope replacement and task replacement are refused without changing either row. Two different requests replacing one tip yield one successor; identical retries replay even after the tip was replaced. |
| no resurrection | Retracting the successor does not return obsolete guidance to default lists. |
| revocation during Git | Delay `placeOf`, revoke/reassign the handle or end the run, then finish Git: the request cannot insert a post. |
| no authority | `get` returns `rendered`, which starts with `[agenthub board]` and contains "carries no user authority". `list` carries a `notice`. |
| nothing emitted | After the worker posts, the coordinator's outbox, message count, `/api/agents/:id/deliveries`, `pending` and `/api/agents/peers` are unchanged, and the run `history` has no board event. |
| retract | The author retracts, and a repeat returns `replayed`. Another participant gets 403 `not_author`. The owner can retract. The post leaves the default list. |
| closed board | After the owner stops the coordinator, the worker's handle gets 410 `agent_ended`, the owner still lists the tree board, and an owner post to it gets 409 `board_closed`. |
| expiry backstop | With a tiny `AGENTHUB_BOARD_EXPIRY_DAYS`, an unpinned post leaves the default list and comes back with `includeFaded=1`. A pinned post stays. |
| bridge | Over stdio (as in `mcp.test.mjs:251-261`), all 23 tools are listed in order, `serverInfo.version` is 0.6.0, and post/list/get/retract round-trip. The initialize `instructions` and the enroll receipt's `instructions` both mention `agenthub_board_post`. |
| SessionStart | With the MCP credential, an ordinary session's SessionStart context holds the ticket plus the board sentence once, and its UserPromptSubmit context holds the ticket alone. A flow-role session gets the sentence. Without the credential, an ordinary session still gets no `hookSpecificOutput`. |
| headless grants | `DELEGATION_TOOLS` lists the four board tools, and `status --headless` reports them as missing for an allowlist written for bridge 0.5.0. |

**Acceptance.** The suite is green. The only existing tests edited are the three pinned lists named under Files. The
boundary test is unchanged. A version-11 database upgrades. `docs/api.md` documents the routes, codes, limits and the
new grant count.

## Slice 2: private boards in use (claimable tasks)

**Files.** `server/core/{board,db,delegation,hub,identity}.mjs`, `mcp/agenthub-mcp.mjs` (tool, version bump),
`cli/headless-grants.mjs`, the three pinned tool lists, new `test/core/board-tasks.test.mjs`, `docs/api.md`.

**Methods.** `claimOwnerOf(principal)` resolves the typed owner described under Shared conventions.
`Board.claim(principal, id, { release, done })` revalidates the current handle, participation, and board
state, then claims with one atomic `UPDATE … WHERE id = ? AND kind = 'task' AND state = 'open' AND
claimed_by IS NULL AND retracted_at IS NULL`. Store both the canonical key and typed record. When
that changes nothing, the same current owner gets 200 `replayed`, another gets 409 `already_claimed`,
and a done/dropped/retracted task gets 409 `task_closed`. Release and done use separate conditional
updates requiring the matching owner and `state='claimed'`; the owner may administratively release.
`Board.releaseClaimsOfAgent(agentId, reason)` reopens that agent's claimed tasks inside the caller's transaction.
`delegation.mjs` calls `this.hub.board?.releaseClaimsOfAgent(a.id, reason)` inside three existing transactions (M5). The one
in `stop()` (`:880-889`) covers owner stop, `agenthub_agent_cancel`, each child stopped by its coordinator's shutdown,
and reconcile's cleanup of orphaned workers. The others are `failAgent()` (`:914-922`) and the `ended` branch of
`settleExit()` (`:608-618`).
`Board.finishTask(post, by)` runs inside `post()` when a `result` post's evidence names `{ type: 'post', id: <task> }`
and the current typed owner holds that task; store `done_owner` as well as its canonical key.
`db.mjs` gains `bpClaim`, `bpRelease`, `bpReleaseHolder`, `bpReleaseRoleBindings` and `bpDone`.

Role lifecycle integration belongs with `Db.unbind`, `unbindRole` and `unbindRun`: select the exact
open binding tuples being closed and release their role claims in the same transaction as the
binding update. These calls already cover flow-role swaps and run completion/stop; no Board import
from the flow engine is needed. Use the durable binding's `bound_at`, not handle generation, so a
credential refresh keeps a legitimate claim while reassigning and later rebinding the same session
cannot resurrect it. Match run/role/session/boundAt, not every claim of that session in other runs.

The lazy `list`/`get`/`claim` safety net uses `claimOwnerLive(owner)`: for agents, a live agent in
this tree; for roles, an active non-deleted run and the exact still-open binding. A role owner is
never looked up in `agents`. Persist stale-claim cleanup before allowing a new claim; it must not
merely project an open task while its row remains claimed. On a closed board clear stale ownership
for the owner's historical view but reject new writes/claims. All operations still reject stale
handles, even when a current handle for the same owner can continue its claim. Bridge:
`agenthub_board_claim { handle, id, release?: boolean, done?: boolean }` → `POST /api/board/:id/claim`.

| Method | Path | Who | Errors |
| --- | --- | --- | --- |
| POST | `/api/board/:id/claim` `{ release?, done? }` | a participant with a handle; the owner may release | 404 `unknown_post`; 400 `not_task` (not a task, or on `shared`); 409 `already_claimed`, `task_closed`, `board_closed`; 403 `not_holder`, `wrong_scope`, `wrong_run` |

**Tests** (`test/core/board-tasks.test.mjs`). Most use the in-process fixture of
`test/core/agent-concurrency-peers.test.mjs:11-64`: `Agents` and `Identity` on a stub hub with `launchAttempt` stubbed,
plus a `Board`. The exit case uses the slice 1 HTTP fixtures.

| Test | Assertion |
| --- | --- |
| race | Two concurrent workers claim in parallel; one gets 200 and the other gets 409 `already_claimed` naming the winner. When the holder claims again it gets 200 `replayed`, and the state stays `claimed`. |
| role ownership | Two role handles race on a run-board task. One wins; list/get preserve that role's claim despite no agent record; the other role cannot release or finish it. |
| role rotation and reassignment | Reissue a handle for the same open binding: the new handle retains the claim and the old handle is refused. Unbind/swap/rebind the same session: release only the old binding's claims, including after restart. |
| run closure | Finishing/stopping a run releases its role claims with the unbind transaction. The owner sees a closed board with no stale claimant; old role handles and new claims are refused. |
| release | Release by the holder leaves the task `open` with a null `claimedBy`. A sibling gets 403 `not_holder`. The owner can release. |
| stop and cancel release | Owner stop of a worker, and the coordinator's `cancel` of one, each reopen that worker's claimed task in the same transaction, while the sibling's claim is untouched. |
| shutdown releases | Stopping the coordinator releases the claims of every child (`stopChildren`). A worker orphaned across a restart has its claims released by reconcile's cleanup. |
| exit releases | A worker whose hub task completed and whose fake process exited (`settleExit` → `ended`) holds no claims. |
| done via result | The holder's `result` post naming the task sets `done`, `doneBy` and `doneAt`. A non-holder's result post leaves the task unchanged. |
| done via claim | `done: true` from the holder marks the task `done`, and a later claim gets 409 `task_closed`. |
| hub tasks untouched | The `agent_tasks` and `agent_attempts` rows are identical before and after every board operation. |

**Dogfood** (labelled, task-specific `AGENTHUB_HOME`, inventory per `AGENTS.md`). A session enrolls through its ticket
and posts four tasks to `tree:<its id>`; this has to be explicit, since its default is still `shared`. It then spawns a
Claude worker and a Codex worker together, each told to work the board until it is empty (M4). Record versions, claims,
collisions and timings, then cancel or stop the agents and clean up.

**Acceptance.** Claims are atomic for both principal kinds. Release commits with agent end or role
unbinding; no board operation changes Hub tasks/attempts or delivery consumption. Query open tasks
without `after` when looking for released work: the insertion cursor does not track in-place changes.

## Slice 3: rating and freshness

**Files.** `server/core/{board,db,hub,identity}.mjs`, `server/integrations/git.mjs` (`isAncestor`),
`mcp/agenthub-mcp.mjs`, `cli/headless-grants.mjs`, the three pinned tool lists, new `test/core/board-rating.test.mjs`,
`docs/api.md`.

**Methods.** `Board.reads` is a `Map<handleId, Set<postId>>` that `get()` fills.
`Board.rate(principal, id, { verdict, reason, checkout })` upserts the vote under the author key and recomputes
the counts. Helpful votes append hub-stamped confirmations for each repo shared with the rater's
actual checkout, increment those repos' confirmation revisions and refresh expiry. Keep historical
confirmations when a vote is later replaced. Owner votes without a selected checkout affect counts
and expiry but cannot invent a Git confirmation. `checkout` is an optional known-root selection on owner
HTTP requests only; reject it from clients, whose actual session cwd supplies the context. Revalidate
after Git and before committing the vote.

`freshnessOf(post, repoViews, votes, now)` combines global rating/age with context-specific Git views.
`git.mjs` gains `isAncestor(cwd, commit, head)` using `merge-base --is-ancestor`, `okCodes: [0, 1]`;
missing objects/errors remain unknown. Select among the authoring/helpful baselines reachable from
the captured reader HEAD. Discard a candidate if another reachable candidate descends from it; use
confirmation time only to choose between the remaining incomparable candidates. If all candidates
are known but none is reachable, drifted applies only to this checkout. Incomplete candidate/diff
checks stay unknown. No automatic fetch, checkout switch or repository write is permitted.

`db.mjs` gains `bvUpsert`, `bvOfPost`, `bcInsert`, `bcOfRepo`, `bpcGet`, `bpcPut` and `bpSetFreshness`
(the last updates only global rating/age). `Board.checkDrift({ maxGitCalls })` runs on the existing
repo timer. A bounded queue rotates through pending `(post, remote, checkoutRoot, headCommit,
confirmationRevision)` views, with bounded discovery and continuation if baseline checks exhaust
the budget. Inventory actual session worktrees as well as configured roots; never pick a root just
because it is first for a remote or is that worktree's main root. Use resolved immutable hashes in
`isAncestor(checkout, baseline, headCommit)` and `changesSince(checkout, baseline, { head: headCommit })`.
Cache the selected baseline, checkedAt and first 20 matching changed paths in `board_repo_checks`.
Treat truncated output as unknown rather than claiming untouched paths. Drift/unknown never set
global `faded_at`; a result for one checkout cannot hide posts in another checkout.

Reads derive checkout context from the client's session cwd, or the owner's explicit known checkout
selection. A HEAD or confirmation change invalidates the cached view. Return unknown/pending and queue
work when the matching cache is absent; keep that labelled row visible rather than running unbounded
Git in the HTTP handler or treating a pending check as an empty list. Default lists hide global
disputed/expired/retracted posts, contextual drifted posts and superseded predecessors. Multi-repo
responses retain each view; any applicable drift makes the combined Git view drifted, otherwise any
unknown makes it unknown. Cursor pagination must advance through checked candidate rows so filtering
cannot skip later visible posts or repeat an exhausted page. Cache eviction preserves confirmations.

Bridge: `agenthub_board_rate { handle, id, verdict: helpful|inaccurate, reason? }` →
`POST /api/board/:id/rate`; an `inaccurate` reply suggests a successor only to the author/owner;
other readers are invited to post independent counter-evidence.

| Method | Path | Who | Errors |
| --- | --- | --- | --- |
| POST | `/api/board/:id/rate` `{ verdict, reason?, checkout? }` | a client whose handle called `get`; owner without that requirement, with optional known checkout | 404 `unknown_post`; 400 `not_rated` (private scope), `verdict`, `reason`, `checkout` (invalid or client-supplied); 413 `too_large` (reason over 300); 409 `not_read`; 403 as in slice 1 |

**Tests** (`test/core/board-rating.test.mjs`; `AGENTHUB_REPO_REFRESH_SECONDS=1`; a `makeRepo` checkout made known by a
SessionStart hook in it):

| Test | Assertion |
| --- | --- |
| read first | `rate` before `get` gets 409 `not_read`; after `get`, 200. |
| one vote | Voting twice under one author key leaves one row, and the counts follow the last verdict. |
| reason | `inaccurate` without a reason gets 400 `reason`; a 301-character reason gets 413 `too_large`. |
| disputed | Two `inaccurate` votes outnumbering `helpful` make the post `disputed`. At 7 days, an unanswered complaint also disputes it: earlier helpful votes do not answer it, but a helpful vote at or after it does, including a late reply. Test boundaries and list visibility with an injected clock. |
| drift | A commit that touches a post's path makes it `drifted`, with `drift` listing that path. A commit elsewhere keeps it `fresh`. |
| confirm | A `helpful` vote at the new `HEAD` appends a confirmation; this reader's selected baseline moves there and the next check reports `fresh`. Earlier branch confirmations are retained. |
| worktrees/clones | Post from an unchanged feature worktree while main has another HEAD: feature remains fresh; main's distinct drift/unknown result never globally fades it. Repeat with two clones of the same remote. |
| older-branch confirmation | Confirm on an older branch after a newer branch was confirmed. The newer reader still selects its descendant baseline, not the later timestamp on the older ancestor. |
| HEAD/cache race | Change checkout HEAD during a delayed check: its result is stored only under the captured hash and cannot become a fresh answer for the new HEAD. A new confirmation invalidates old-revision cache rows. |
| bounded unknown | Missing objects, absent reader checkout, exhausted budget and truncated diff yield labelled unknown/pending rows, without repository writes or unbounded Git on list/get. |
| unreachable | In a disposable repo, reset to before every known baseline: this checkout is drifted. If an older baseline remains reachable, evaluate that baseline rather than automatically fading the post. |
| unknown | A post without a matching reader checkout is `unknown`; another user's checkout of that remote is not silently substituted. |
| expiry | A `helpful` vote moves `expires_at` to the vote time plus the expiry, and pinned posts never expire. Faded posts leave the default list and return with `includeFaded`. |
| private | Rating a `tree:` post gets 400 `not_rated`. The owner rates a shared post without calling `get` and gets 200. |

**Acceptance.** Ratings apply in the response; Git views are isolated by checkout, immutable HEAD
and confirmation revision. Checks obey `maxGitCalls`, never delete, and ignore working-tree edits.

## Slice 4: Board tab in the UI

**Files.** New `ui/views/board.js`, `test/ui/board-ui.test.mjs`. Modified: `ui/views/nav.js`, `ui/app.js`, `ui/lib/api.js`,
`ui/mock/server.mjs`, `server/core/{board,db,hub}.mjs` (`remove`, owner listing, `deleteBoardPost`, route), `docs/api.md`.

| Method | Path | Who | Errors |
| --- | --- | --- | --- |
| DELETE | `/api/board/:id` | owner only (`ownerOnly()`, since the path matches `CLIENT_PATHS`) | 404 `unknown_post`; 403 `client_scope`; 409 `post_linked` for any predecessor/successor link; returns `{ removed: { post, repos, votes, confirmations, checks } }` |

Owner rating and retraction reuse slices 1 and 3. **Tests:** filters (scope, kind, freshness, supersession),
explicit checkout selection, contextual status, rate, retract, and a delete dialog listing what goes.
Refuse deleting either end of a supersession link; unlinked deletion removes dependent rows in one transaction.
**Acceptance:** UI tests pass; the delete response names exactly the rows it removed.

## Open questions for the reviewer

1. Partly answered by PR 28: an ordinary session reaches boards by enrolling as a coordinator with its ticket (M3). Is
   becoming a coordinator an acceptable price just for posting to `shared`?
2. Answered by PR 28: the sentence goes into agent guidance, the bridge instructions, and the SessionStart context of
   sessions that get a ticket or hold a handle (M14).
3. When a body carries stamped fields, should they be rejected with 400 `stamped_field` (assumed) or ignored?
4. For an agent, is `role` its agent role? For a flow role, is `taskId` null or the current step execution id?
5. Are `paths` relative to the repo root (assumed) or to the cwd (`repoIdentity.prefix`)?
6. Is `local:<main root>` acceptable as the remote of a repository without an origin?
7. Resolved by review: role claims use the typed run/role/session/boundAt binding identity, and release
   transactionally on unbinding/reassignment/run end; credential rotation alone does not release them.
8. Who sets `dropped` (M18)? Should a `result` post that names a task held by someone else be refused?
9. Should retracted posts be hidden like faded ones (assumed), or get a filter of their own?
10. Post-level precedence remains proposed: disputed > contextual drifted > expired > unknown > fresh.
    Resolved by review: missing commits/checks are unknown; fully known but unreachable baselines are
    drifted only in that checkout. Global state must not inherit a checkout-local result.
11. Reads are kept per handle, so a resume loses them. Should they be kept per author key instead?
12. Must evidence ids exist? Must the poster be able to read them, given that artifacts are run-scoped?
13. Resolved by review: supersession requires the exact same scope and the predecessor's author or owner.
    Tasks cannot be superseded; publication across scopes remains a separate explicit post.
14. Resolved by review: refuse deleting any post linked into a supersession chain (`post_linked`).
    Retraction is available and never restores superseded guidance automatically.
15. Should the owner's UI get an SSE `board` event, or stay pull-only too?
16. Should `AGENTHUB_BOARD_EXPIRY_DAYS` be a documented setting, or test-only?
17. Partly answered by PR 28: tree tests use the in-process fixture of `agent-concurrency-peers.test.mjs:11-64`. Should
    `spawnWorker` still be copied for the HTTP tests (assumed), or moved into a shared helper?
18. Should a coordinator with no tasks default to `shared` (assumed), given that its tree appears with its first spawn?
19. Should the board tools join `DELEGATION_TOOLS` (assumed), even though the list is named for delegation?
20. May a live worker whose task completed still post and claim on its tree board (assumed yes), when `send` already
    refuses it (M4)?
21. After a stop, re-enrolling gives the same session a new `agentId`. Should it still be able to retract its earlier
    posts?
