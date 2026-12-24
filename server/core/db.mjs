/**
 * SQLite persistence (node:sqlite, WAL) — the hub's primary state store, `<AGENTHUB_HOME>/state.db`.
 *
 * The hub keeps live objects in memory (sessions, runs, alerts) and writes them here in one
 * transaction per debounced flush. The message archive is append-only and written as each message
 * is recorded, before the in-memory window clips or evicts anything, so it holds every hook message
 * in full. Flow definitions stay JSON files (flows/, ~/.agenthub/flows/); each run stores an
 * immutable snapshot of the definition it started with.
 *
 * Schema changes are numbered migrations tracked in PRAGMA user_version. The first start on a home
 * that still has state.json imports it once (idempotent: keyed by the file's SHA-256) and renames it
 * to state.json.imported-<time>.bak. A state.json that cannot be parsed is never discarded: it is
 * left in place untouched and reported until someone fixes or moves it.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { preserveLegacyGitReferences } from '../integrations/legacy-git.mjs';

const MIGRATIONS = [
  // 1: initial schema
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE sessions (
     id TEXT PRIMARY KEY, agent TEXT NOT NULL, session_id TEXT NOT NULL, cwd TEXT, status TEXT,
     created_at INTEGER, last_event_at INTEGER, forgotten_at INTEGER, data TEXT NOT NULL);
   CREATE TABLE runs (
     id TEXT PRIMARY KEY, flow_id TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
     ended_at INTEGER, deleted_at INTEGER, flow_snapshot TEXT NOT NULL, data TEXT NOT NULL);
   CREATE TRIGGER runs_flow_snapshot_immutable BEFORE UPDATE OF flow_snapshot ON runs
     WHEN NEW.flow_snapshot IS NOT OLD.flow_snapshot
     BEGIN SELECT RAISE(ABORT, 'a run''s flow snapshot is immutable'); END;
   CREATE TABLE run_sessions (
     run_id TEXT NOT NULL, role TEXT NOT NULL, session_id TEXT NOT NULL, bound_at INTEGER NOT NULL,
     unbound_at INTEGER, launched INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (run_id, role, session_id, bound_at));
   CREATE INDEX run_sessions_session ON run_sessions(session_id);
   CREATE TABLE messages (
     id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT, run_role TEXT, ts INTEGER NOT NULL,
     kind TEXT NOT NULL, direction TEXT, text TEXT NOT NULL, text_chars INTEGER NOT NULL, meta TEXT,
     transport TEXT, delivered_at INTEGER, eval TEXT, source TEXT NOT NULL);
   CREATE INDEX messages_session ON messages(session_id, id);
   CREATE INDEX messages_run ON messages(run_id, id);
   CREATE TABLE transcript_entries (
     id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, agent TEXT NOT NULL, run_id TEXT, run_role TEXT,
     source TEXT NOT NULL, file TEXT, line_pos INTEGER, dedup_key TEXT NOT NULL, ts INTEGER, captured_at INTEGER NOT NULL,
     entry_role TEXT, kind TEXT, tool TEXT, text TEXT NOT NULL, text_chars INTEGER NOT NULL, is_error INTEGER NOT NULL DEFAULT 0,
     matched_entry_id INTEGER, UNIQUE (session_id, dedup_key));
   CREATE INDEX transcript_run ON transcript_entries(run_id, id);
   CREATE INDEX transcript_session ON transcript_entries(session_id, id);
   CREATE TABLE transcript_cursors (
     session_id TEXT NOT NULL, file TEXT NOT NULL, pos INTEGER NOT NULL, size INTEGER NOT NULL, ino TEXT,
     head_len INTEGER NOT NULL DEFAULT 0, head_hash TEXT, last_sig TEXT, updated_at INTEGER NOT NULL,
     PRIMARY KEY (session_id, file));
   CREATE TABLE alerts (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, data TEXT NOT NULL);`,
  // 2: Stop-hook entries are matched per turn; each transcript entry stands in for at most one of them
  `CREATE INDEX transcript_matched ON transcript_entries(matched_entry_id);
   CREATE INDEX transcript_session_source ON transcript_entries(session_id, source, ts);`,
  // 3: hub summaries of archived messages, kept beside (never instead of) the original text.
  //    `source` types the reference: 'message' = messages.id (transcript entries would be 'transcript').
  `CREATE TABLE message_summaries (
     source TEXT NOT NULL, ref_id INTEGER NOT NULL, status TEXT NOT NULL, summary TEXT, model TEXT, error TEXT,
     source_chars INTEGER, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     PRIMARY KEY (source, ref_id));
   CREATE INDEX message_summaries_updated ON message_summaries(updated_at);`,
  // 4: a tool call and its result share the agent's own call id (Claude tool_use.id / tool_use_id, Codex call_id)
  `ALTER TABLE transcript_entries ADD COLUMN call_id TEXT;
   CREATE INDEX transcript_call ON transcript_entries(session_id, call_id);`,
  // 5: step executions (each visit of a step that waits for an answer has an identity: the role, the session and
  //    the generation it was opened for, its completion receipt and the state of its effects) and immutable artifact
  //    revisions (a plan, review or design exactly as validated, addressed by id, never by a mutable "latest")
  `CREATE TABLE step_executions (
     id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), step TEXT NOT NULL, role TEXT NOT NULL, session_id TEXT,
     round INTEGER NOT NULL, generation INTEGER NOT NULL, kind TEXT NOT NULL, parent_id TEXT, state TEXT NOT NULL,
     started_at INTEGER NOT NULL, ended_at INTEGER, completion TEXT, effects TEXT, note TEXT);
   CREATE INDEX step_executions_run ON step_executions(run_id, started_at);
   CREATE TABLE artifact_revisions (
     id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), execution_id TEXT REFERENCES step_executions(id), step TEXT, role TEXT, session_id TEXT,
     kind TEXT NOT NULL, schema TEXT NOT NULL, content TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, summary TEXT NOT NULL,
     parent_id TEXT REFERENCES artifact_revisions(id), source TEXT NOT NULL, message_id INTEGER, idempotency_key TEXT, audit TEXT, created_at INTEGER NOT NULL);
   CREATE INDEX artifact_revisions_run ON artifact_revisions(run_id, created_at);
   CREATE UNIQUE INDEX artifact_revisions_key ON artifact_revisions(run_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
   CREATE TRIGGER artifact_revisions_immutable BEFORE UPDATE ON artifact_revisions
     BEGIN SELECT RAISE(ABORT, 'an artifact revision is immutable'); END;`,
  // 6: MCP role identity (docs/api.md: MCP): one-use enrollment tokens per role binding (hashed; the connect
  //    receipt kept for replays), role-scoped session handles (hashed), and preflight probes (short-lived)
  `CREATE TABLE enrollments (
     id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), role TEXT NOT NULL, session_id TEXT, generation INTEGER NOT NULL,
     token_hash TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, revoked_at INTEGER, reason TEXT,
     request_id TEXT, receipt TEXT);
   CREATE INDEX enrollments_run ON enrollments(run_id, role, created_at);
   CREATE TABLE role_handles (
     id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), role TEXT NOT NULL, session_id TEXT, generation INTEGER NOT NULL,
     enrollment_id TEXT REFERENCES enrollments(id), handle_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER, reason TEXT);
   CREATE INDEX role_handles_run ON role_handles(run_id, role);
   CREATE TABLE preflight_probes (
     id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), role TEXT NOT NULL, handle_id TEXT REFERENCES role_handles(id), generation INTEGER NOT NULL,
     purpose TEXT NOT NULL, payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
   CREATE INDEX preflight_probes_expiry ON preflight_probes(expires_at);`,
  // 7: review evidence (docs/api.md: Review evidence): immutable workspace snapshots (the changed files of a
  //    workspace as the reviewer was given them, with their content in the blob store), the blobs each snapshot or
  //    baseline references (reference-aware cleanup), and the evidence a step execution carries
  `CREATE TABLE workspace_snapshots (
     id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), execution_id TEXT REFERENCES step_executions(id), role TEXT, session_id TEXT,
     workspace_id TEXT, path TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, files INTEGER NOT NULL, bytes INTEGER NOT NULL,
     manifest TEXT NOT NULL, created_at INTEGER NOT NULL);
   CREATE INDEX workspace_snapshots_run ON workspace_snapshots(run_id, created_at);
   CREATE TRIGGER workspace_snapshots_immutable BEFORE UPDATE ON workspace_snapshots
     BEGIN SELECT RAISE(ABORT, 'a workspace snapshot is immutable'); END;
   CREATE TABLE blob_refs (ref TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY (ref, hash));
   CREATE INDEX blob_refs_hash ON blob_refs(hash);
   ALTER TABLE step_executions ADD COLUMN evidence TEXT;`,
  // 8: the owner's review drafts (docs/api.md: Review workspace): one per run and review revision, saved with a
  //    revision counter so two tabs never overwrite each other unknowingly
  `CREATE TABLE review_drafts (
     run_id TEXT NOT NULL REFERENCES runs(id), key TEXT NOT NULL, rev INTEGER NOT NULL, data TEXT NOT NULL, client TEXT, updated_at INTEGER NOT NULL,
     PRIMARY KEY (run_id, key));`,
  // 9: provider-reported usage and durable incremental transcript cursors.
  `CREATE TABLE usage_events (
     session_id TEXT NOT NULL, event_key TEXT NOT NULL, ts INTEGER, model TEXT, run_id TEXT, role TEXT, data TEXT NOT NULL,
     PRIMARY KEY(session_id, event_key));
   CREATE INDEX usage_events_run ON usage_events(run_id);
   CREATE TABLE usage_cursors (session_id TEXT NOT NULL, file TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(session_id,file));`,
  // 10: cross-runtime delegation (docs/api.md: Agents): agents (a coordinator or a worker, labelled, never hidden), the
  //    one task a coordinator delegates to a worker, the attempts (processes) the hub starts for an agent, and the
  //    deliveries between agents with their three states (accepted, injected, consumed). Enrollments and handles may
  //    stand for an agent's attempt instead of a flow role: the two tables are rebuilt with run_id and role nullable
  //    (SQLite's documented procedure: foreign keys are off while migrate() runs and checked before the version moves).
  `CREATE TABLE agents (
     id TEXT PRIMARY KEY, runtime TEXT NOT NULL, role TEXT NOT NULL, owner_id TEXT NOT NULL, delegated_by TEXT REFERENCES agents(id),
     session_id TEXT, cwd TEXT NOT NULL, model TEXT, label TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, ended_at INTEGER,
     data TEXT NOT NULL);
   CREATE INDEX agents_session ON agents(session_id);
   CREATE TABLE agent_tasks (
     id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES agents(id), coordinator_id TEXT NOT NULL REFERENCES agents(id),
     request_id TEXT NOT NULL, prompt TEXT NOT NULL, state TEXT NOT NULL, result TEXT, created_at INTEGER NOT NULL, completed_at INTEGER,
     completion_request_id TEXT);
   CREATE UNIQUE INDEX agent_tasks_request ON agent_tasks(coordinator_id, request_id);
   CREATE INDEX agent_tasks_worker ON agent_tasks(worker_id, created_at);
   CREATE TABLE agent_attempts (
     id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), kind TEXT NOT NULL, launch_id TEXT NOT NULL,
     pid INTEGER, log_file TEXT, command TEXT, state TEXT NOT NULL, started_at INTEGER, registered_at INTEGER, exited_at INTEGER, exit TEXT,
     reserved_at INTEGER NOT NULL);
   CREATE UNIQUE INDEX agent_attempts_launch ON agent_attempts(launch_id);
   CREATE INDEX agent_attempts_agent ON agent_attempts(agent_id, reserved_at);
   CREATE TABLE agent_deliveries (
     id TEXT PRIMARY KEY, to_agent_id TEXT NOT NULL REFERENCES agents(id), from_agent_id TEXT NOT NULL REFERENCES agents(id),
     task_id TEXT REFERENCES agent_tasks(id), kind TEXT NOT NULL, text TEXT NOT NULL, text_hash TEXT NOT NULL, send_request_id TEXT,
     message_id INTEGER, accepted_at INTEGER NOT NULL, injected_at INTEGER, consumed_at INTEGER, attempts TEXT NOT NULL);
   CREATE UNIQUE INDEX agent_deliveries_send ON agent_deliveries(from_agent_id, send_request_id) WHERE send_request_id IS NOT NULL;
   CREATE INDEX agent_deliveries_pending ON agent_deliveries(to_agent_id, consumed_at);
   CREATE TABLE enrollments_v10 (
     id TEXT PRIMARY KEY, run_id TEXT REFERENCES runs(id), role TEXT, session_id TEXT, generation INTEGER NOT NULL,
     token_hash TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, revoked_at INTEGER, reason TEXT,
     request_id TEXT, receipt TEXT, agent_id TEXT REFERENCES agents(id), attempt_id TEXT REFERENCES agent_attempts(id));
   INSERT INTO enrollments_v10 (id, run_id, role, session_id, generation, token_hash, created_at, expires_at, used_at, revoked_at, reason, request_id, receipt)
     SELECT id, run_id, role, session_id, generation, token_hash, created_at, expires_at, used_at, revoked_at, reason, request_id, receipt FROM enrollments;
   DROP TABLE enrollments;
   ALTER TABLE enrollments_v10 RENAME TO enrollments;
   CREATE INDEX enrollments_run ON enrollments(run_id, role, created_at);
   CREATE INDEX enrollments_agent ON enrollments(agent_id, created_at);
   CREATE TABLE role_handles_v10 (
     id TEXT PRIMARY KEY, run_id TEXT REFERENCES runs(id), role TEXT, session_id TEXT, generation INTEGER NOT NULL,
     enrollment_id TEXT REFERENCES enrollments(id), handle_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER, reason TEXT,
     agent_id TEXT REFERENCES agents(id), attempt_id TEXT REFERENCES agent_attempts(id));
   INSERT INTO role_handles_v10 (id, run_id, role, session_id, generation, enrollment_id, handle_hash, created_at, last_used_at, revoked_at, reason)
     SELECT id, run_id, role, session_id, generation, enrollment_id, handle_hash, created_at, last_used_at, revoked_at, reason FROM role_handles;
   DROP TABLE role_handles;
   ALTER TABLE role_handles_v10 RENAME TO role_handles;
   CREATE INDEX role_handles_run ON role_handles(run_id, role);
   CREATE INDEX role_handles_agent ON role_handles(agent_id);`,
  // 11: an owner dropping a delivery is not acknowledgement by its recipient.
  `ALTER TABLE agent_deliveries ADD COLUMN dropped_at INTEGER;
   UPDATE agent_deliveries SET dropped_at = consumed_at, consumed_at = NULL
     WHERE consumed_at IS NOT NULL AND EXISTS (
       SELECT 1 FROM json_each(CASE WHEN json_valid(agent_deliveries.attempts) THEN agent_deliveries.attempts ELSE '[]' END)
       WHERE json_extract(value, '$.transport') = 'dropped');`,
  // 12: boards (docs/api.md: Boards): append-only posts on the shared board or a run's / delegation tree's private board,
  //     stamped with their author, context and place; the repositories each post applies to (immutable authoring commit);
  //     readers' votes; the confirmation history helpful votes build; and a disposable per-checkout freshness cache.
  //     `seq` orders posts and is never reused; `id` is what posts and tools reference.
  `CREATE TABLE board_posts (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, author_key TEXT NOT NULL,
     request_id TEXT, scope TEXT NOT NULL, scope_id TEXT,
     kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, tags TEXT, paths TEXT, evidence TEXT,
     supersedes TEXT REFERENCES board_posts(id), superseded_by TEXT REFERENCES board_posts(id), superseded_at INTEGER,
     pinned INTEGER NOT NULL DEFAULT 0,
     session_id TEXT, runtime TEXT, agent_id TEXT, attempt_id TEXT, label TEXT,
     run_id TEXT, role TEXT, task_id TEXT, coordinator_id TEXT, root_coordinator_id TEXT, cwd TEXT, workspace TEXT, org TEXT,
     state TEXT, claimed_by TEXT, claim_owner TEXT, claimed_at INTEGER, done_by TEXT, done_owner TEXT, done_at INTEGER,
     helpful INTEGER NOT NULL DEFAULT 0, inaccurate INTEGER NOT NULL DEFAULT 0, expires_at INTEGER,
     freshness TEXT NOT NULL DEFAULT 'fresh', faded_at INTEGER,
     retracted_at INTEGER, retracted_by TEXT, retract_reason TEXT);
   CREATE UNIQUE INDEX board_posts_request ON board_posts(author_key, request_id) WHERE request_id IS NOT NULL;
   CREATE UNIQUE INDEX board_successor ON board_posts(supersedes) WHERE supersedes IS NOT NULL;
   CREATE INDEX board_scope ON board_posts(scope, scope_id, seq);
   CREATE INDEX board_claims ON board_posts(claimed_by) WHERE claimed_by IS NOT NULL;
   CREATE TABLE board_post_repos (
     post_id TEXT NOT NULL REFERENCES board_posts(id), remote TEXT NOT NULL, root TEXT, main TEXT, branch TEXT,
     commit_id TEXT, confirmation_revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (post_id, remote));
   CREATE INDEX board_repo_remote ON board_post_repos(remote, post_id);
   CREATE TABLE board_votes (
     post_id TEXT NOT NULL REFERENCES board_posts(id), voter TEXT NOT NULL,
     verdict TEXT NOT NULL, reason TEXT, commit_id TEXT, at INTEGER NOT NULL, PRIMARY KEY (post_id, voter));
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
     FOREIGN KEY (post_id, remote) REFERENCES board_post_repos(post_id, remote));`,
  // 13: preserve recorded Git context of old reviews before optional source-copy cleanup (data migration below).
  `SELECT 1;`,
  // 14: keep native progress markers and recorded prompt labels when a run outlives its session.
  // Leave old rows unlabelled. Their text alone cannot tell us who submitted a prompt.
  `ALTER TABLE transcript_entries ADD COLUMN phase TEXT;
   ALTER TABLE transcript_entries ADD COLUMN entry_label TEXT;
   ALTER TABLE transcript_entries ADD COLUMN prompt_from TEXT;
   ALTER TABLE transcript_cursors ADD COLUMN late_queue INTEGER NOT NULL DEFAULT 0;`,
  // 15: read-only comparisons of existing sessions (docs/api.md: Session comparisons): the sessions the owner chose, by
  //     stable id and in order, the title each had when chosen, and the start and first handoff confirmed for each.
  //     Nothing references sessions, messages or runs, so forgetting a session or deleting a run leaves a comparison
  //     in place, and deleting a comparison removes only these rows. Parallel alternatives (runs) are separate.
  `CREATE TABLE session_comparisons (
     id TEXT PRIMARY KEY, title TEXT NOT NULL, rev INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE TABLE session_comparison_members (
     comparison_id TEXT NOT NULL REFERENCES session_comparisons(id) ON DELETE CASCADE, position INTEGER NOT NULL,
     session_id TEXT NOT NULL, agent TEXT NOT NULL, selected_title TEXT, selected_at INTEGER NOT NULL,
     start_message_id INTEGER, start_ts INTEGER, start_confirmed_at INTEGER,
     handoff_message_id INTEGER, handoff_ts INTEGER, handoff_confirmed_at INTEGER,
     PRIMARY KEY (comparison_id, session_id), UNIQUE (comparison_id, position));
   CREATE INDEX session_comparison_members_session ON session_comparison_members(session_id);`,
  // 16: collaborations between two existing sessions (server/core/session-links.mjs): the assignment one session gave
  //     another, by their stable ids, and every message exchanged under it with the time it reached each delivery state.
  //     Process ids, handles and proofs never enter these rows, and they reference neither sessions nor messages:
  //     forgetting a session or losing an archive write leaves the exchange in place. `request_hash` tells a retry from a
  //     changed payload; the first request has none of its own, the assignment's request created it. `from_title` is the
  //     sender's title when it wrote, so a rename does not change the text an acknowledgement is checked against.
  `CREATE TABLE session_assignments (
     id TEXT PRIMARY KEY, caller_id TEXT NOT NULL, target_id TEXT NOT NULL, role TEXT NOT NULL, task TEXT NOT NULL, cwd TEXT, code TEXT,
     request_id TEXT NOT NULL, request_hash TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'released')),
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     released_at INTEGER, released_by TEXT, release_request_id TEXT, release_reason TEXT, withdrawn INTEGER,
     CHECK (caller_id <> target_id), CHECK ((state = 'released') = (released_at IS NOT NULL)));
   CREATE UNIQUE INDEX session_assignments_request ON session_assignments(caller_id, request_id);
   CREATE INDEX session_assignments_target ON session_assignments(target_id, state);
   CREATE TABLE session_deliveries (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, assignment_id TEXT NOT NULL REFERENCES session_assignments(id),
     from_id TEXT NOT NULL, from_title TEXT NOT NULL, to_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
     request_id TEXT, request_hash TEXT, reply_to TEXT REFERENCES session_deliveries(id), message_id INTEGER,
     accepted_at INTEGER NOT NULL, submitted_at INTEGER, delivered_at INTEGER, transport TEXT, acknowledged_at INTEGER,
     answered_at INTEGER, answered_by TEXT REFERENCES session_deliveries(id), withdrawn_at INTEGER, withdrawn_reason TEXT,
     CHECK (withdrawn_at IS NULL OR delivered_at IS NULL));
   CREATE UNIQUE INDEX session_deliveries_request ON session_deliveries(assignment_id, from_id, request_id);
   CREATE INDEX session_deliveries_assignment ON session_deliveries(assignment_id, seq);
   CREATE INDEX session_deliveries_unread ON session_deliveries(to_id, seq) WHERE acknowledged_at IS NULL AND withdrawn_at IS NULL;
   CREATE INDEX session_deliveries_unsent ON session_deliveries(to_id, seq) WHERE delivered_at IS NULL AND withdrawn_at IS NULL;`,
];
export const SCHEMA_VERSION = MIGRATIONS.length;
export const MIGRATION_SQL = MIGRATIONS; // read by the upgrade tests, which build older databases from the first migrations
/** Tables a migration rebuilds (other tables reference them): their foreign keys are checked before the version moves on. */
const REBUILT_TABLES = { 10: ['enrollments', 'role_handles'] };
const LISTING_META_CHARS = 4000;
const LINK_DELIVERY_META = 'seq, id, assignment_id, from_id, from_title, to_id, kind, request_id, request_hash, reply_to, message_id, accepted_at, submitted_at, delivered_at, transport, acknowledged_at, answered_at, answered_by, withdrawn_at, withdrawn_reason';
const ARTIFACT_META = 'id, run_id, execution_id, step, role, session_id, kind, schema, hash, bytes, summary, parent_id, source, message_id, idempotency_key, audit, created_at';

const n = (v) => (v === undefined || v === null || Number.isNaN(v) ? null : typeof v === 'boolean' ? Number(v) : v);
const j = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
const parse = (text, fallback = null) => { if (text == null) return fallback; try { return JSON.parse(text); } catch { return fallback; } };
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

export class Db {
  constructor(file) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.inTx = false;
    this.afterCommit = []; // cache updates of the open transaction: applied on COMMIT, dropped on ROLLBACK
    this.migrate();
    this.cache = { sessions: new Map(), runs: new Map(), alerts: null, meta: new Map() };
    const q = (sql) => this.db.prepare(sql);
    this.q = {
      metaGet: q('SELECT value FROM meta WHERE key = ?'),
      metaSet: q('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
      sessionUpsert: q(`INSERT INTO sessions (id, agent, session_id, cwd, status, created_at, last_event_at, forgotten_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT(id) DO UPDATE SET agent = excluded.agent, session_id = excluded.session_id, cwd = excluded.cwd, status = excluded.status,
          last_event_at = excluded.last_event_at, forgotten_at = NULL, data = excluded.data`),
      sessionInsertIfNew: q('INSERT INTO sessions (id, agent, session_id, cwd, status, created_at, last_event_at, forgotten_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?) ON CONFLICT(id) DO NOTHING'),
      sessionForget: q('UPDATE sessions SET forgotten_at = ? WHERE id = ?'),
      sessionsLive: q('SELECT id, data FROM sessions WHERE forgotten_at IS NULL'),
      sessionsForgotten: q('SELECT id FROM sessions WHERE forgotten_at IS NOT NULL'),
      runUpsert: q(`INSERT INTO runs (id, flow_id, status, created_at, ended_at, deleted_at, flow_snapshot, data) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status = excluded.status, ended_at = excluded.ended_at, data = excluded.data`),
      runInsertIfNew: q('INSERT INTO runs (id, flow_id, status, created_at, ended_at, deleted_at, flow_snapshot, data) VALUES (?, ?, ?, ?, ?, NULL, ?, ?) ON CONFLICT(id) DO NOTHING'),
      runDelete: q('UPDATE runs SET deleted_at = ? WHERE id = ?'),
      runsLive: q('SELECT id, flow_snapshot, data FROM runs WHERE deleted_at IS NULL'),
      runGet: q('SELECT id, flow_id, status, created_at, ended_at, deleted_at FROM runs WHERE id = ?'),
      bind: q('INSERT OR IGNORE INTO run_sessions (run_id, role, session_id, bound_at, unbound_at, launched) VALUES (?, ?, ?, ?, NULL, ?)'),
      unbind: q('UPDATE run_sessions SET unbound_at = ? WHERE run_id = ? AND session_id = ? AND unbound_at IS NULL'),
      unbindRun: q('UPDATE run_sessions SET unbound_at = ? WHERE run_id = ? AND unbound_at IS NULL'),
      unbindRole: q('UPDATE run_sessions SET unbound_at = ? WHERE run_id = ? AND role = ? AND unbound_at IS NULL'),
      runSessions: q('SELECT run_id AS runId, role, session_id AS sessionId, bound_at AS boundAt, unbound_at AS unboundAt, launched FROM run_sessions WHERE run_id = ? ORDER BY bound_at'),
      msgInsert: q(`INSERT INTO messages (id, session_id, run_id, run_role, ts, kind, direction, text, text_chars, meta, transport, delivered_at, eval, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      msgUpdate: q(`UPDATE messages SET transport = coalesce(?, transport), delivered_at = coalesce(?, delivered_at), eval = coalesce(?, eval),
        meta = CASE WHEN ? IS NULL THEN meta ELSE json_set(coalesce(meta, '{}'), '$.deliveredAfterId', ?) END WHERE id = ?`),
      msgMaxId: q('SELECT max(id) AS id FROM messages'),
      msgWindow: q('SELECT * FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?'),
      msgConversationWindow: q("SELECT * FROM messages WHERE session_id = ? AND kind NOT IN ('tool', 'event') ORDER BY id DESC LIMIT ?"),
      msgGet: q('SELECT * FROM messages WHERE id = ?'),
      instructionMeta: q('SELECT id, session_id, run_id, run_role, direction, meta, text_chars FROM messages WHERE id = ?'),
      msgCountSession: q('SELECT count(*) AS c FROM messages WHERE session_id = ?'),
      msgCountRun: q('SELECT count(*) AS c FROM messages WHERE run_id = ?'),
      teInsert: q(`INSERT OR IGNORE INTO transcript_entries (session_id, agent, run_id, run_role, source, file, line_pos, dedup_key, ts, captured_at, entry_role, kind, tool, text, text_chars, is_error, call_id, phase, entry_label, prompt_from)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      // The transcript copy of one Stop entry: same session and run, same text, written during that
      // turn (after the previous Stop of the session, at most 5 s after this one), not yet claimed.
      teStopsUnmatched: q("SELECT id, run_id, ts, text FROM transcript_entries WHERE session_id = ? AND source = 'stop-hook' AND matched_entry_id IS NULL ORDER BY ts, id"),
      tePrevStop: q("SELECT max(ts) AS ts FROM transcript_entries WHERE session_id = ? AND source = 'stop-hook' AND (ts < ? OR (ts = ? AND id < ?))"),
      teCandidate: q(`SELECT t.id FROM transcript_entries t WHERE t.session_id = ? AND t.run_id IS ? AND t.source = 'transcript'
          AND t.entry_role = 'assistant' AND t.kind = 'text' AND trim(t.text) = trim(?)
          AND (t.ts IS NULL OR (t.ts > ? AND t.ts <= ?))
          AND NOT EXISTS (SELECT 1 FROM transcript_entries u WHERE u.matched_entry_id = t.id)
        ORDER BY t.ts DESC, t.id DESC LIMIT 1`),
      teSetMatch: q('UPDATE transcript_entries SET matched_entry_id = ? WHERE id = ?'),
      sessionBindings: q('SELECT run_id AS runId, role, bound_at AS boundAt, unbound_at AS unboundAt FROM run_sessions WHERE session_id = ? ORDER BY bound_at'),
      teCountRun: q('SELECT count(*) AS c FROM transcript_entries WHERE run_id = ?'),
      cursorGet: q('SELECT * FROM transcript_cursors WHERE session_id = ? AND file = ?'),
      cursorSet: q(`INSERT INTO transcript_cursors (session_id, file, pos, size, ino, head_len, head_hash, last_sig, late_queue, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, file) DO UPDATE SET pos = excluded.pos, size = excluded.size, ino = excluded.ino, head_len = excluded.head_len,
          head_hash = excluded.head_hash, last_sig = excluded.last_sig, late_queue = excluded.late_queue, updated_at = excluded.updated_at`),
      alertsAll: q('SELECT data FROM alerts ORDER BY ts DESC'),
      alertsClear: q('DELETE FROM alerts'),
      alertInsert: q('INSERT OR REPLACE INTO alerts (id, ts, data) VALUES (?, ?, ?)'),
      // Run membership of every session (ended runs included, deleted runs not), for grouping.
      sessionRunsAll: q(`SELECT rs.session_id AS sessionId, rs.run_id AS runId, rs.role, rs.bound_at AS boundAt, rs.unbound_at AS unboundAt, rs.launched,
          r.flow_id AS flowId, r.status, r.created_at AS createdAt FROM run_sessions rs JOIN runs r ON r.id = rs.run_id WHERE r.deleted_at IS NULL ORDER BY rs.bound_at`),
      firstPrompts: q("SELECT text FROM messages WHERE session_id = ? AND kind = 'user' ORDER BY id LIMIT ?"),
      sumGet: q('SELECT * FROM message_summaries WHERE source = ? AND ref_id = ?'),
      sumUpsert: q(`INSERT INTO message_summaries (source, ref_id, status, summary, model, error, source_chars, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source, ref_id) DO UPDATE SET status = excluded.status, summary = excluded.summary, model = excluded.model, error = excluded.error,
          source_chars = excluded.source_chars, attempts = excluded.attempts, updated_at = excluded.updated_at`),
      // Catch-up cursor (updated_at, ref_id): strictly after it, in that order; ties on the time are broken by the id.
      sumSinceRun: q(`SELECT s.*, m.session_id AS session_id FROM message_summaries s JOIN messages m ON s.source = 'message' AND m.id = s.ref_id
        WHERE m.run_id = ? AND (s.updated_at > ? OR (s.updated_at = ? AND s.ref_id > ?)) ORDER BY s.updated_at, s.ref_id LIMIT ?`),
      sumMaxUpdated: q('SELECT max(updated_at) AS t FROM message_summaries'),
      xInsert: q(`INSERT INTO step_executions (id, run_id, step, role, session_id, round, generation, kind, parent_id, state, started_at, ended_at, completion, effects, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      xUpdate: q('UPDATE step_executions SET state = coalesce(?, state), ended_at = coalesce(?, ended_at), completion = coalesce(?, completion), effects = coalesce(?, effects), note = coalesce(?, note), evidence = coalesce(?, evidence) WHERE id = ?'),
      xGet: q('SELECT * FROM step_executions WHERE id = ?'),
      xRun: q('SELECT * FROM step_executions WHERE run_id = ? ORDER BY started_at, rowid'),
      xOpen: q("SELECT * FROM step_executions WHERE state = 'open' ORDER BY started_at, rowid"),
      // Completed executions whose effects (checks, routing, the next prompt) were not recorded as finished: resumed after a restart.
      xPending: q(`SELECT x.* FROM step_executions x JOIN runs r ON r.id = x.run_id WHERE x.state = 'completed' AND x.effects IS NOT NULL
        AND json_extract(x.effects, '$.state') IN ('pending', 'checked', 'routed') AND r.deleted_at IS NULL ORDER BY x.started_at, x.rowid`),
      aInsert: q(`INSERT INTO artifact_revisions (id, run_id, execution_id, step, role, session_id, kind, schema, content, hash, bytes, summary, parent_id, source, message_id, idempotency_key, audit, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      aGet: q('SELECT * FROM artifact_revisions WHERE id = ?'),
      aMeta: q(`SELECT ${ARTIFACT_META} FROM artifact_revisions WHERE id = ?`),
      aByKey: q(`SELECT ${ARTIFACT_META} FROM artifact_revisions WHERE run_id = ? AND idempotency_key = ?`),
      aRun: q(`SELECT ${ARTIFACT_META} FROM artifact_revisions WHERE run_id = ? ORDER BY created_at, rowid`),
      enInsert: q('INSERT INTO enrollments (id, run_id, role, session_id, generation, token_hash, created_at, expires_at, used_at, revoked_at, reason, request_id, receipt, agent_id, attempt_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)'),
      enRevokeAgent: q('UPDATE enrollments SET revoked_at = ?, reason = ? WHERE agent_id = ? AND revoked_at IS NULL AND used_at IS NULL'),
      enRevokeAttempt: q('UPDATE enrollments SET revoked_at = ?, reason = ? WHERE attempt_id = ? AND revoked_at IS NULL AND used_at IS NULL'),
      hRevokeAgent: q('UPDATE role_handles SET revoked_at = ?, reason = ? WHERE agent_id = ? AND revoked_at IS NULL'),
      hRevokeAttempt: q('UPDATE role_handles SET revoked_at = ?, reason = ? WHERE attempt_id = ? AND revoked_at IS NULL'),
      // ---- agents (docs/api.md: Agents): rows written in their own transactions as they change, never through persist()
      agUpsert: q(`INSERT INTO agents (id, runtime, role, owner_id, delegated_by, session_id, cwd, model, label, state, created_at, ended_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, model = excluded.model, label = excluded.label, state = excluded.state, ended_at = excluded.ended_at, data = excluded.data`),
      agGet: q('SELECT * FROM agents WHERE id = ?'),
      agAll: q('SELECT * FROM agents ORDER BY created_at, rowid'),
      agBySession: q('SELECT * FROM agents WHERE session_id = ? ORDER BY created_at DESC, rowid DESC'),
      tkInsert: q('INSERT INTO agent_tasks (id, worker_id, coordinator_id, request_id, prompt, state, result, created_at, completed_at, completion_request_id) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL)'),
      tkUpdate: q('UPDATE agent_tasks SET state = coalesce(?, state), result = coalesce(?, result), completed_at = coalesce(?, completed_at), completion_request_id = coalesce(?, completion_request_id) WHERE id = ?'),
      tkGet: q('SELECT * FROM agent_tasks WHERE id = ?'),
      tkByRequest: q('SELECT * FROM agent_tasks WHERE coordinator_id = ? AND request_id = ?'),
      tkOfCoordinator: q('SELECT * FROM agent_tasks WHERE coordinator_id = ? ORDER BY created_at, rowid'),
      tkOfWorker: q('SELECT * FROM agent_tasks WHERE worker_id = ? ORDER BY created_at, rowid'),
      atInsert: q('INSERT INTO agent_attempts (id, agent_id, kind, launch_id, pid, log_file, command, state, started_at, registered_at, exited_at, exit, reserved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)'),
      atUpdate: q('UPDATE agent_attempts SET pid = coalesce(?, pid), log_file = coalesce(?, log_file), command = coalesce(?, command), state = coalesce(?, state), started_at = coalesce(?, started_at), registered_at = coalesce(?, registered_at), exited_at = coalesce(?, exited_at), exit = coalesce(?, exit) WHERE id = ?'),
      atGet: q('SELECT * FROM agent_attempts WHERE id = ?'),
      atByLaunch: q('SELECT * FROM agent_attempts WHERE launch_id = ?'),
      atOfAgent: q('SELECT * FROM agent_attempts WHERE agent_id = ? ORDER BY reserved_at, rowid'),
      atLive: q("SELECT * FROM agent_attempts WHERE state IN ('reserved', 'launching', 'registered') ORDER BY reserved_at, rowid"),
      dlInsert: q('INSERT INTO agent_deliveries (id, to_agent_id, from_agent_id, task_id, kind, text, text_hash, send_request_id, message_id, accepted_at, injected_at, consumed_at, attempts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?)'),
      dlUpdate: q('UPDATE agent_deliveries SET message_id = coalesce(?, message_id), injected_at = coalesce(?, injected_at), consumed_at = coalesce(?, consumed_at), dropped_at = coalesce(?, dropped_at), attempts = coalesce(?, attempts) WHERE id = ?'),
      // Compare insertion order with the task's committed result delivery: timestamps can tie or move backwards.
      // Resolve the anchor in the same query, rather than persisting an implicit rowid outside this table.
      dlTaskUpdate: q(`SELECT d.* FROM agent_deliveries d JOIN agent_deliveries completion
        ON completion.task_id = d.task_id AND completion.to_agent_id = d.to_agent_id
          AND completion.from_agent_id = d.from_agent_id AND completion.kind = 'result'
        WHERE d.to_agent_id = ? AND d.from_agent_id = ? AND d.task_id = ?
          AND d.kind = 'message' AND d.rowid > completion.rowid AND d.dropped_at IS NULL
        ORDER BY d.rowid DESC LIMIT 1`),
      dlGet: q('SELECT * FROM agent_deliveries WHERE id = ?'),
      dlBySend: q('SELECT * FROM agent_deliveries WHERE from_agent_id = ? AND send_request_id = ?'),
      dlPending: q('SELECT * FROM agent_deliveries WHERE to_agent_id = ? AND consumed_at IS NULL AND dropped_at IS NULL ORDER BY accepted_at, rowid'),
      dlOfAgent: q('SELECT * FROM agent_deliveries WHERE to_agent_id = ? OR from_agent_id = ? ORDER BY accepted_at, rowid'),
      dlPendingAgents: q('SELECT DISTINCT to_agent_id AS agentId FROM agent_deliveries WHERE consumed_at IS NULL AND dropped_at IS NULL'),
      enGet: q('SELECT * FROM enrollments WHERE id = ?'),
      enRun: q('SELECT * FROM enrollments WHERE run_id = ? ORDER BY created_at, rowid'),
      enUse: q('UPDATE enrollments SET used_at = ?, session_id = coalesce(?, session_id), request_id = ?, receipt = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL'),
      enSession: q('UPDATE enrollments SET session_id = ? WHERE id = ?'),
      enRevoke: q('UPDATE enrollments SET revoked_at = ?, reason = ? WHERE run_id = ? AND role = ? AND revoked_at IS NULL AND used_at IS NULL'),
      enRevokeRun: q('UPDATE enrollments SET revoked_at = ?, reason = ? WHERE run_id = ? AND revoked_at IS NULL AND used_at IS NULL'),
      hInsert: q('INSERT INTO role_handles (id, run_id, role, session_id, generation, enrollment_id, handle_hash, created_at, last_used_at, revoked_at, reason, agent_id, attempt_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)'),
      hGet: q('SELECT * FROM role_handles WHERE id = ?'),
      hRun: q('SELECT * FROM role_handles WHERE run_id = ? ORDER BY created_at, rowid'),
      hTouch: q('UPDATE role_handles SET last_used_at = ? WHERE id = ?'),
      hRevoke: q('UPDATE role_handles SET revoked_at = ?, reason = ? WHERE run_id = ? AND role = ? AND revoked_at IS NULL'),
      hRevokeRun: q('UPDATE role_handles SET revoked_at = ?, reason = ? WHERE run_id = ? AND revoked_at IS NULL'),
      hActive: q('SELECT run_id AS runId, role, agent_id AS agentId, attempt_id AS attemptId, session_id AS sessionId, created_at AS createdAt, last_used_at AS lastUsedAt FROM role_handles WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 200'),
      pInsert: q('INSERT INTO preflight_probes (id, run_id, role, handle_id, generation, purpose, payload, hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      pGet: q('SELECT * FROM preflight_probes WHERE id = ?'),
      pSweep: q('DELETE FROM preflight_probes WHERE expires_at < ?'),
      rdGet: q('SELECT * FROM review_drafts WHERE run_id = ? AND key = ?'),
      rdInsert: q('INSERT OR IGNORE INTO review_drafts (run_id, key, rev, data, client, updated_at) VALUES (?, ?, 1, ?, ?, ?)'),
      rdUpdate: q('UPDATE review_drafts SET rev = rev + 1, data = ?, client = ?, updated_at = ? WHERE run_id = ? AND key = ? AND rev = ?'),
      // ---- boards (docs/api.md: Boards): posts are written in their own transaction as they are made, never through persist()
      bpInsert: q(`INSERT INTO board_posts (id, created_at, author_key, request_id, scope, scope_id, kind, title, body, tags, paths, evidence, supersedes, pinned,
          session_id, runtime, agent_id, attempt_id, label, run_id, role, task_id, coordinator_id, root_coordinator_id, cwd, workspace, org, state, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      bpGet: q('SELECT * FROM board_posts WHERE id = ?'),
      bpByRequest: q('SELECT * FROM board_posts WHERE author_key = ? AND request_id = ?'),
      bpRetract: q('UPDATE board_posts SET retracted_at = ?, retracted_by = ?, retract_reason = ? WHERE id = ? AND retracted_at IS NULL'),
      bpSupersede: q('UPDATE board_posts SET superseded_by = ?, superseded_at = ? WHERE id = ? AND superseded_by IS NULL'),
      bpClaim: q("UPDATE board_posts SET state = 'claimed', claimed_by = ?, claim_owner = ?, claimed_at = ? WHERE id = ? AND kind = 'task' AND scope != 'shared' AND state = 'open' AND claimed_by IS NULL AND retracted_at IS NULL"),
      bpClaimed: q("SELECT * FROM board_posts WHERE scope = ? AND scope_id = ? AND state = 'claimed'"),
      bpRelease: q("UPDATE board_posts SET state = 'open', claimed_by = NULL, claim_owner = NULL, claimed_at = NULL WHERE id = ? AND kind = 'task' AND state = 'claimed' AND claimed_by IS ?"),
      bpReleaseHolder: q("UPDATE board_posts SET state = 'open', claimed_by = NULL, claim_owner = NULL, claimed_at = NULL WHERE kind = 'task' AND state = 'claimed' AND claimed_by = ?"),
      bpDone: q("UPDATE board_posts SET state = 'done', done_by = ?, done_owner = ?, done_at = ?, claimed_by = NULL, claim_owner = NULL, claimed_at = NULL WHERE id = ? AND kind = 'task' AND scope != 'shared' AND state = 'claimed' AND claimed_by = ? AND retracted_at IS NULL"),
      bprInsert: q('INSERT INTO board_post_repos (post_id, remote, root, main, branch, commit_id) VALUES (?, ?, ?, ?, ?, ?)'),
      bprOfPost: q('SELECT * FROM board_post_repos WHERE post_id = ? ORDER BY rowid'),
      bvOfPost: q('SELECT * FROM board_votes WHERE post_id = ? ORDER BY at, rowid'),
      bcInsert: q('INSERT INTO board_confirmations (post_id, remote, commit_id, confirmer, confirmed_at) VALUES (?, ?, ?, ?, ?)'),
      bcOfRepo: q('SELECT * FROM board_confirmations WHERE post_id = ? AND remote = ? ORDER BY confirmed_at, id'),
      bcCommits: q('SELECT commit_id, max(confirmed_at) AS at FROM board_confirmations WHERE post_id = ? AND remote = ? GROUP BY commit_id ORDER BY at DESC LIMIT ?'),
      bvUpsert: q(`INSERT INTO board_votes (post_id, voter, verdict, reason, commit_id, at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(post_id, voter) DO UPDATE SET verdict = excluded.verdict, reason = excluded.reason, commit_id = excluded.commit_id, at = excluded.at`),
      bprBump: q('UPDATE board_post_repos SET confirmation_revision = confirmation_revision + 1 WHERE post_id = ? AND remote = ?'),
      bpExpiry: q('UPDATE board_posts SET expires_at = ? WHERE id = ?'),
      bpCounts: q('UPDATE board_posts SET helpful = ?, inaccurate = ? WHERE id = ?'),
      bpDrop: q("UPDATE board_posts SET state = 'dropped', claimed_by = NULL, claim_owner = NULL, claimed_at = NULL WHERE id = ? AND kind = 'task'"),
      bpDelete: q('DELETE FROM board_posts WHERE id = ?'),
      brcGet: q('SELECT * FROM board_repo_checks WHERE post_id = ? AND remote = ? AND checkout_root = ? AND head_commit = ? AND confirmation_revision = ?'),
      brcPut: q(`INSERT OR REPLACE INTO board_repo_checks (post_id, remote, checkout_root, head_commit, confirmation_revision, baseline_commit, baseline_at, freshness, checked_at, drift, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      brcTrim: q('DELETE FROM board_repo_checks WHERE rowid IN (SELECT rowid FROM board_repo_checks ORDER BY checked_at DESC, rowid DESC LIMIT -1 OFFSET ?)'),
      // ---- collaborations (docs/api.md: Session collaboration): written in their own transactions as they change, never through persist().
      // Every step of a delivery is a compare-and-set: it applies once, and never to a message that was taken back.
      sessionStored: q('SELECT data FROM sessions WHERE id = ?'),
      saInsert: q(`INSERT INTO session_assignments (id, caller_id, target_id, role, task, cwd, code, request_id, request_hash, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`),
      saGet: q('SELECT * FROM session_assignments WHERE id = ?'),
      saByRequest: q('SELECT * FROM session_assignments WHERE caller_id = ? AND request_id = ?'),
      saOpenBetween: q("SELECT * FROM session_assignments WHERE caller_id = ? AND target_id = ? AND state = 'open' ORDER BY created_at DESC, rowid DESC LIMIT 1"),
      saTouch: q('UPDATE session_assignments SET updated_at = max(?, updated_at + 1) WHERE id = ?'),
      saRelease: q("UPDATE session_assignments SET state = 'released', released_at = ?, released_by = ?, release_request_id = ?, release_reason = ?, withdrawn = ? WHERE id = ? AND state = 'open'"),
      saCounts: q(`SELECT caller_id AS id, count(*) AS n, sum(state = 'open') AS open FROM session_assignments GROUP BY caller_id
        UNION ALL SELECT target_id AS id, count(*) AS n, sum(state = 'open') AS open FROM session_assignments GROUP BY target_id`),
      sdInsert: q(`INSERT INTO session_deliveries (id, assignment_id, from_id, from_title, to_id, kind, text, request_id, request_hash, reply_to, accepted_at, withdrawn_at, withdrawn_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      sdGet: q('SELECT * FROM session_deliveries WHERE id = ?'),
      sdByRequest: q('SELECT * FROM session_deliveries WHERE assignment_id = ? AND from_id = ? AND request_id = ?'),
      sdOf: q('SELECT * FROM session_deliveries WHERE assignment_id = ? ORDER BY seq'),
      sdMetaOf: q(`SELECT ${LINK_DELIVERY_META} FROM session_deliveries WHERE assignment_id = ? ORDER BY seq`),
      sdFirst: q(`SELECT ${LINK_DELIVERY_META} FROM session_deliveries WHERE assignment_id = ? ORDER BY seq LIMIT 1`),
      sdLast: q(`SELECT ${LINK_DELIVERY_META} FROM session_deliveries WHERE assignment_id = ? ORDER BY seq DESC LIMIT 1`),
      sdUnsentOf: q(`SELECT ${LINK_DELIVERY_META} FROM session_deliveries WHERE assignment_id = ? AND delivered_at IS NULL AND withdrawn_at IS NULL ORDER BY seq`),
      sdUnsentTo: q(`SELECT ${LINK_DELIVERY_META} FROM session_deliveries WHERE to_id = ? AND delivered_at IS NULL AND withdrawn_at IS NULL ORDER BY seq`),
      sdUnsentCounts: q(`SELECT d.to_id AS id, count(*) AS n, sum(a.state = 'open') AS open FROM session_deliveries d JOIN session_assignments a ON a.id = d.assignment_id
        WHERE d.delivered_at IS NULL AND d.withdrawn_at IS NULL GROUP BY d.to_id`),
      sdUnread: q(`SELECT d.* FROM session_deliveries d JOIN session_assignments a ON a.id = d.assignment_id
        WHERE d.to_id = ? AND d.acknowledged_at IS NULL AND d.withdrawn_at IS NULL AND a.state = 'open' ORDER BY d.seq`),
      sdUnreadOf: q('SELECT * FROM session_deliveries WHERE to_id = ? AND assignment_id = ? AND acknowledged_at IS NULL AND withdrawn_at IS NULL ORDER BY seq'),
      // What a result without a reply-to answers: the oldest request the recipient was handed. One it has not seen yet is not
      // answered; only the first request may count while it is in the Codex queue, since nothing else reveals the assignment.
      sdUnanswered: q(`SELECT ${LINK_DELIVERY_META} FROM session_deliveries WHERE assignment_id = ? AND to_id = ? AND kind IN ('request', 'follow-up')
        AND answered_at IS NULL AND withdrawn_at IS NULL AND (delivered_at IS NOT NULL OR (submitted_at IS NOT NULL AND kind = 'request')) ORDER BY seq LIMIT 1`),
      // Handed over or taken back, and the recipient's archived message does not say so.
      sdStaleMessages: q(`SELECT d.* FROM session_deliveries d JOIN messages m ON m.id = d.message_id
        WHERE (d.delivered_at IS NOT NULL AND m.delivered_at IS NULL) OR (d.withdrawn_at IS NOT NULL AND m.transport IS NOT 'withdrawn') ORDER BY d.seq`),
      sdMessage: q('UPDATE session_deliveries SET message_id = ? WHERE id = ?'),
      sdRoute: q('UPDATE session_deliveries SET transport = ? WHERE id = ? AND transport IS NOT ? AND delivered_at IS NULL AND withdrawn_at IS NULL'),
      sdSubmit: q('UPDATE session_deliveries SET submitted_at = ?, transport = ? WHERE id = ? AND submitted_at IS NULL AND delivered_at IS NULL AND withdrawn_at IS NULL'),
      sdDeliver: q('UPDATE session_deliveries SET delivered_at = ?, transport = ? WHERE id = ? AND delivered_at IS NULL AND withdrawn_at IS NULL'),
      sdAcknowledge: q('UPDATE session_deliveries SET acknowledged_at = ? WHERE id = ? AND acknowledged_at IS NULL AND withdrawn_at IS NULL'),
      sdAnswer: q('UPDATE session_deliveries SET answered_at = ?, answered_by = ? WHERE id = ? AND answered_at IS NULL AND withdrawn_at IS NULL'),
      // Its answer was taken back before anyone was handed it: the request is open again.
      sdUnanswer: q('UPDATE session_deliveries SET answered_at = NULL, answered_by = NULL WHERE assignment_id = ? AND answered_by = ?'),
      sdUnanswerWithdrawn: q('UPDATE session_deliveries SET answered_at = NULL, answered_by = NULL WHERE answered_by IN (SELECT id FROM session_deliveries WHERE withdrawn_at IS NOT NULL)'),
      sdWithdraw: q('UPDATE session_deliveries SET withdrawn_at = ?, withdrawn_reason = ? WHERE id = ? AND delivered_at IS NULL AND withdrawn_at IS NULL'),
      bprCount: q('SELECT count(*) AS n FROM board_post_repos WHERE post_id = ?'), bprDelete: q('DELETE FROM board_post_repos WHERE post_id = ?'),
      bvCount: q('SELECT count(*) AS n FROM board_votes WHERE post_id = ?'), bvDelete: q('DELETE FROM board_votes WHERE post_id = ?'),
      bcCount: q('SELECT count(*) AS n FROM board_confirmations WHERE post_id = ?'), bcDelete: q('DELETE FROM board_confirmations WHERE post_id = ?'),
      brcCount: q('SELECT count(*) AS n FROM board_repo_checks WHERE post_id = ?'), brcDelete: q('DELETE FROM board_repo_checks WHERE post_id = ?'),
    };
    this.sessionRunsDirty = true; this.sessionRunsCache = new Map();
    this.linkCountsDirty = true; this.linkCountsCache = new Map();
    this.lastSummaryAt = this.q.sumMaxUpdated.get().t || 0;
  }

  close() { try { this.db.close(); } catch { /* already closed */ } }

  /** Run fn inside one transaction (nested calls join the outer one). */
  tx(fn) {
    if (this.inTx) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTx = true; this.afterCommit = [];
    let committed = false;
    try { const r = fn(); this.db.exec('COMMIT'); committed = true; return r; }
    catch (err) { try { this.db.exec('ROLLBACK'); } catch { /* nothing to roll back */ } throw err; }
    finally {
      this.inTx = false;
      const done = this.afterCommit; this.afterCommit = [];
      if (committed) for (const f of done) f();
    }
  }

  /** Run `fn` once the open transaction commits (dropped on rollback); outside a transaction, now. */
  onCommit(fn) { if (this.inTx) this.afterCommit.push(fn); else fn(); }

  /**
   * Remember that a row now holds `value` (the flush skips unchanged rows). Inside a transaction
   * this only takes effect once it commits: after a rollback the row is written again next time.
   */
  remember(map, key, value) {
    const apply = map instanceof Map ? () => (value === undefined ? map.delete(key) : map.set(key, value)) : () => { map[key] = value ?? null; };
    if (this.inTx) this.afterCommit.push(apply); else apply();
  }

  migrate() {
    const v = this.db.prepare('PRAGMA user_version').get().user_version;
    if (v > SCHEMA_VERSION) throw new Error(`${this.file} has schema version ${v}, newer than this hub understands (${SCHEMA_VERSION}); refusing to open it`);
    if (v === MIGRATIONS.length) return;
    // A migration that rebuilds a table other tables reference drops and recreates it under the same name: SQLite's
    // procedure for that needs foreign keys off for the duration (the pragma is a no-op inside a transaction), and
    // the rebuilt tables are checked before their migration's version is recorded.
    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      for (let i = v; i < MIGRATIONS.length; i += 1) {
        this.tx(() => {
          this.db.exec(MIGRATIONS[i]);
          if (i + 1 === 13) preserveLegacyGitReferences(this.db);
          for (const table of REBUILT_TABLES[i + 1] || []) {
            const bad = this.db.prepare(`PRAGMA foreign_key_check(${table})`).all();
            if (bad.length) throw new Error(`migration ${i + 1} leaves ${bad.length} row(s) of ${table} with a dangling reference to ${bad[0].parent}; rolled back`);
          }
          this.db.exec(`PRAGMA user_version = ${i + 1}`);
        });
      }
    } finally { this.db.exec('PRAGMA foreign_keys = ON'); }
  }

  getMeta(key) { return parse(this.q.metaGet.get(key)?.value ?? null); }
  setMeta(key, value) { this.q.metaSet.run(key, JSON.stringify(value)); this.remember(this.cache.meta, key, JSON.stringify(value)); }

  // ------------------------------------------------------------ state.json import
  /**
   * Import a v1 state.json once. Returns { status, note } for the hub to log/alert:
   *   none | imported | already-imported | changed-after-import | corrupt
   */
  importStateJson(file) {
    let raw;
    try { raw = fs.readFileSync(file); } catch (err) { if (err.code === 'ENOENT') return { status: 'none' }; return { status: 'corrupt', note: `could not read ${file}: ${err.message}; it was left in place` }; }
    const sha = sha256(raw);
    const prior = this.getMeta('import.state_json');
    if (prior?.sha === sha) {
      const backup = this.backupImported(file);
      return { status: 'already-imported', note: `${file} was imported on ${new Date(prior.at).toISOString()}${backup ? `; moved to ${backup}` : ''}` };
    }
    if (prior) return { status: 'changed-after-import', note: `${file} changed after it was imported on ${new Date(prior.at).toISOString()} (an older hub version may have run). It was NOT imported again and was left in place; state now lives in ${this.file}.` };
    let data;
    try { data = JSON.parse(raw.toString('utf8')); } catch (err) { return { status: 'corrupt', note: `${file} is not valid JSON (${err.message}). It was left in place untouched; the hub started without it. Fix or move the file and restart to import it.` }; }
    if (!data || typeof data !== 'object' || Array.isArray(data) || (data.sessions != null && (typeof data.sessions !== 'object' || Array.isArray(data.sessions)))) {
      return { status: 'corrupt', note: `${file} does not look like agenthub state (no sessions object). It was left in place untouched.` };
    }
    const counts = { sessions: 0, messages: 0, runs: 0, alerts: 0, rejected: [], remapped: 0, merged: 0, duplicates: 0, conflicts: [] };
    this.tx(() => {
      // Message ids are global. A hub that ran before this import (e.g. while the file was corrupt)
      // has used ids that the file uses too: such messages get fresh ids above everything in use.
      let legacyMax = 0;
      for (const x of Object.values(data.sessions || {})) for (const m of Array.isArray(x?.messages) ? x.messages : []) if (Number.isInteger(m?.id) && m.id > legacyMax) legacyMax = m.id;
      let seq = Math.max(Number(this.getMeta('msgSeq')) || 0, Number(data.msgSeq) || 0, this.q.msgMaxId.get().id || 0, legacyMax);
      const seen = new Set();
      for (const [id, s] of Object.entries(data.sessions || {})) {
        if (!s || typeof s !== 'object' || typeof s.agent !== 'string' || typeof s.sessionId !== 'string') { counts.rejected.push(`session ${id}`); continue; }
        const { messages, ...rest } = s;
        const remap = new Map();
        const rows = [];
        for (const m of Array.isArray(messages) ? messages : []) {
          if (!m || typeof m !== 'object' || !Number.isInteger(m.id)) { counts.rejected.push(`message in ${id}`); continue; }
          const text = typeof m.text === 'string' ? m.text : m.text == null ? '' : JSON.stringify(m.text);
          const have = this.q.msgGet.get(m.id);
          if (have && have.session_id === id && have.text === text && have.ts === (n(m.ts) ?? have.ts) && have.source === 'import') { counts.duplicates += 1; continue; }
          let mid = m.id;
          if (have || seen.has(m.id)) { mid = ++seq; remap.set(m.id, mid); counts.remapped += 1; }
          seen.add(mid);
          rows.push({ ...m, id: mid, meta: remap.has(m.id) ? { ...(m.meta || {}), importedId: m.id } : m.meta, sessionId: id, runId: m.meta?.runId || null, runRole: null, source: 'import' });
        }
        if (Array.isArray(rest.outbox)) rest.outbox = rest.outbox.map((it) => (it && remap.has(it.id) ? { ...it, id: remap.get(it.id) } : it));
        const r = this.q.sessionInsertIfNew.run(id, s.agent, s.sessionId, n(s.cwd), n(s.status), n(s.createdAt), n(s.lastEventAt), JSON.stringify({ ...rest, id }));
        if (Number(r.changes) === 0) counts.merged += 1; // the hub already knows this session: its newer row is kept, the old messages are added
        counts.sessions += 1;
        for (const row of rows) { this.insertMessage(row); counts.messages += 1; }
      }
      for (const [id, r] of Object.entries(data.runs || {})) {
        if (!r || typeof r !== 'object' || typeof r.flowId !== 'string') { counts.rejected.push(`run ${id}`); continue; }
        const { flow, ...rest } = r;
        const res = this.q.runInsertIfNew.run(id, r.flowId, String(r.status || 'stopped'), n(r.createdAt) ?? Date.now(), n(r.endedAt), JSON.stringify(flow || { id: r.flowId, missing: true }), JSON.stringify({ ...rest, id }));
        if (Number(res.changes) === 0) { counts.conflicts.push(`run ${id}`); continue; } // a different run already has this id
        for (const [role, sid] of Object.entries(r.bindings || {})) if (typeof sid === 'string') this.q.bind.run(id, role, sid, n(r.createdAt) ?? Date.now(), 0);
        if (r.status !== 'running') this.q.unbindRun.run(n(r.endedAt) ?? Date.now(), id);
        counts.runs += 1;
      }
      for (const a of Array.isArray(data.alerts) ? data.alerts : []) {
        if (!a || typeof a !== 'object' || !a.id) { counts.rejected.push('alert'); continue; }
        this.q.alertInsert.run(String(a.id), n(a.ts) ?? Date.now(), JSON.stringify(a)); counts.alerts += 1;
      }
      if (Array.isArray(data.repos)) { const known = this.getMeta('repos') || []; this.setMeta('repos', [...new Set([...known, ...data.repos.filter((x) => typeof x === 'string')])]); }
      if (data.digest && !this.getMeta('digest')) this.setMeta('digest', data.digest);
      this.setMeta('msgSeq', Math.max(seq, this.q.msgMaxId.get().id || 0));
      this.setMeta('import.state_json', { sha, at: Date.now(), file, counts: { ...counts, rejected: counts.rejected.length, conflicts: counts.conflicts.length } });
    });
    const backup = this.backupImported(file);
    const kinds = (list) => [...new Set(list.map((r) => r.split(' ')[0]))].join(', ');
    const rej = counts.rejected.length ? `; ${counts.rejected.length} malformed entr${counts.rejected.length === 1 ? 'y was' : 'ies were'} not imported (${kinds(counts.rejected)}) and remain in the backup` : '';
    const conf = counts.conflicts.length ? `; ${counts.conflicts.length} entr${counts.conflicts.length === 1 ? 'y' : 'ies'} not imported because the database already has a different one with the same id (${counts.conflicts.join(', ')}); they remain in the backup` : '';
    const remapped = counts.remapped ? `; ${counts.remapped} message id(s) were already used by this hub and were renumbered (the old id is kept as meta.importedId)` : '';
    const merged = counts.merged ? `; ${counts.merged} session(s) already existed and kept their current details (their old messages were added)` : '';
    const problems = counts.rejected.length + counts.conflicts.length;
    return { status: 'imported', rejected: problems, note: `imported ${file}: ${counts.sessions} sessions, ${counts.messages} messages, ${counts.runs} runs, ${counts.alerts} alerts${rej}${conf}${remapped}${merged}; backup kept at ${backup || file}` };
  }

  backupImported(file) {
    const target = `${file}.imported-${stamp()}.bak`;
    try { fs.renameSync(file, target); const prior = this.getMeta('import.state_json'); if (prior) this.setMeta('import.state_json', { ...prior, backup: target }); return target; } catch { return null; }
  }

  // ------------------------------------------------------------ load
  /** Everything the hub keeps in memory. `problems` lists rows that could not be parsed (they stay in the database). */
  load({ messageWindow = 400, clipText = (t) => t } = {}) {
    const problems = [];
    const sessions = {};
    for (const row of this.q.sessionsLive.all()) {
      const s = parse(row.data);
      if (!s || typeof s !== 'object') { problems.push(`session ${row.id}: stored data is not valid JSON; kept in the database, not loaded`); continue; }
      s.id = row.id;
      const latest = this.q.msgWindow.all(row.id, messageWindow);
      // Match the live window's policy: keep conversational exchanges plus the latest 40 entries.
      // A restart after a long tool-heavy turn must not replace the conversation with only tools.
      const conversation = messageWindow > 40 && latest.length === messageWindow
        ? this.q.msgConversationWindow.all(row.id, messageWindow - 40) : [];
      const rows = [...new Map([...latest, ...conversation].map((m) => [m.id, m])).values()].sort((a, b) => a.id - b.id);
      while (rows.length > messageWindow) {
        const i = rows.findIndex((m, k) => ['tool', 'event'].includes(m.kind) && k < rows.length - 40);
        rows.splice(i < 0 ? 0 : i, 1);
      }
      s.messages = rows.map((m) => this.toMessage(m, clipText));
      sessions[row.id] = s;
      this.cache.sessions.set(row.id, row.data);
    }
    const runs = {};
    for (const row of this.q.runsLive.all()) {
      const r = parse(row.data); const flow = parse(row.flow_snapshot);
      if (!r || typeof r !== 'object' || !flow) { problems.push(`run ${row.id}: stored data is not valid JSON; kept in the database, not loaded`); continue; }
      r.id = row.id; r.flow = flow;
      runs[row.id] = r;
      this.cache.runs.set(row.id, row.data);
    }
    const alerts = [];
    for (const row of this.q.alertsAll.all()) { const a = parse(row.data); if (a && a.id) alerts.push(a); }
    this.cache.alerts = JSON.stringify(alerts);
    const msgSeq = Math.max(Number(this.getMeta('msgSeq')) || 0, this.q.msgMaxId.get().id || 0);
    return { sessions, runs, alerts, repos: this.getMeta('repos') || [], digest: this.getMeta('digest'), msgSeq, problems };
  }

  toMessage(row, clipText = (t) => t) {
    const m = { id: row.id, ts: row.ts, kind: row.kind, text: clipText(row.text) };
    if (m.text !== row.text) m.fullChars = row.text_chars; // clipped for the window; the archive has it all
    const meta = parse(row.meta); if (meta) m.meta = meta;
    if (row.direction) m.direction = row.direction;
    if (row.transport) m.transport = row.transport;
    if (row.delivered_at) m.deliveredAt = row.delivered_at;
    const ev = parse(row.eval); if (ev) m.eval = ev;
    return m;
  }

  // ------------------------------------------------------------ writes
  /** Debounced full flush: only rows whose JSON changed are written. */
  persist({ sessions, runs, alerts, repos, digest, msgSeq, messageUpdates }) {
    this.tx(() => {
      for (const s of Object.values(sessions)) {
        const { messages, ...rest } = s;
        const data = JSON.stringify(rest);
        if (this.cache.sessions.get(s.id) === data) continue;
        this.q.sessionUpsert.run(s.id, s.agent, s.sessionId, n(s.cwd), n(s.status), n(s.createdAt), n(s.lastEventAt), data);
        this.remember(this.cache.sessions, s.id, data);
      }
      for (const r of Object.values(runs)) {
        const { flow, ...rest } = r;
        const data = JSON.stringify(rest);
        if (this.cache.runs.get(r.id) === data) continue;
        this.q.runUpsert.run(r.id, r.flowId, r.status, r.createdAt, n(r.endedAt), JSON.stringify(flow || { id: r.flowId, missing: true }), data);
        this.remember(this.cache.runs, r.id, data);
      }
      const a = JSON.stringify(alerts);
      if (this.cache.alerts !== a) { this.q.alertsClear.run(); for (const x of alerts) this.q.alertInsert.run(String(x.id), x.ts, JSON.stringify(x)); this.remember(this.cache, 'alerts', a); }
      for (const [key, value] of [['repos', repos], ['digest', digest ?? null], ['msgSeq', msgSeq]]) {
        const v = JSON.stringify(value);
        if (this.cache.meta.get(key) !== v) { this.q.metaSet.run(key, v); this.remember(this.cache.meta, key, v); }
      }
      for (const [id, u] of messageUpdates || []) this.q.msgUpdate.run(n(u.transport), n(u.deliveredAt), j(u.eval), n(u.deliveredAfterId), n(u.deliveredAfterId), id);
    });
  }

  /** The archive copy of one message, full text. A message id is never reused: a conflict throws. */
  insertMessage(m) {
    const text = typeof m.text === 'string' ? m.text : m.text == null ? '' : JSON.stringify(m.text);
    this.q.msgInsert.run(m.id, m.sessionId, n(m.runId), n(m.runRole), n(m.ts) ?? Date.now(), String(m.kind || 'event'), n(m.direction), text, text.length,
      j(m.meta && Object.keys(m.meta).length ? m.meta : null), n(m.transport), n(m.deliveredAt), j(m.eval), m.source || 'hook');
  }

  forgetSession(id) { this.q.sessionForget.run(Date.now(), id); this.remember(this.cache.sessions, id, undefined); }
  forgottenSessionIds() { return new Set(this.q.sessionsForgotten.all().map((r) => r.id)); }
  deleteRun(id) { this.q.runDelete.run(Date.now(), id); this.remember(this.cache.runs, id, undefined); this.sessionRunsDirty = true; }
  /** Write a run row now (start, startup failure): a crash before the next flush must not lose it. */
  saveRun(r) { this.sessionRunsDirty = true; const { flow, ...rest } = r; const data = JSON.stringify(rest); this.q.runUpsert.run(r.id, r.flowId, r.status, r.createdAt, n(r.endedAt), JSON.stringify(flow), data); this.remember(this.cache.runs, r.id, data); }

  bind(runId, role, sessionId, { launched = false, at = Date.now() } = {}) { this.q.bind.run(runId, role, sessionId, at, launched ? 1 : 0); this.sessionRunsDirty = true; }
  unbind(runId, sessionId, at = Date.now()) {
    this.tx(() => { this.releaseBoardClaimsOfBindings(this.runSessions(runId).filter(b => b.sessionId === sessionId && b.unboundAt == null)); this.q.unbind.run(at, runId, sessionId); });
    this.sessionRunsDirty = true;
  }
  unbindRole(runId, role, at = Date.now()) {
    this.tx(() => { this.releaseBoardClaimsOfBindings(this.runSessions(runId).filter(b => b.role === role && b.unboundAt == null)); this.q.unbindRole.run(at, runId, role); });
    this.sessionRunsDirty = true;
  }
  unbindRun(runId, at = Date.now()) {
    this.tx(() => { this.releaseBoardClaimsOfBindings(this.runSessions(runId).filter(b => b.unboundAt == null)); this.q.unbindRun.run(at, runId); });
    this.sessionRunsDirty = true;
  }

  /**
   * sessionId -> the runs it took part in, oldest first: [{ runId, flowId, roles, role, status, boundAt, unboundAt, launched }].
   * A session bound to several runs lists each once (`role` is its latest role there; `roles` all of them).
   * Recomputed after bindings change (one query), so publishing a session stays cheap.
   */
  sessionRunsMap() {
    if (!this.sessionRunsDirty) return this.sessionRunsCache;
    const map = new Map();
    for (const r of this.q.sessionRunsAll.all()) {
      const list = map.get(r.sessionId) || []; map.set(r.sessionId, list);
      let e = list.find((x) => x.runId === r.runId);
      if (!e) { e = { runId: r.runId, flowId: r.flowId, roles: [], role: null, status: r.status, createdAt: r.createdAt, boundAt: r.boundAt, unboundAt: r.unboundAt, launched: !!r.launched }; list.push(e); }
      if (!e.roles.includes(r.role)) e.roles.push(r.role);
      e.role = r.role; e.unboundAt = r.unboundAt; e.launched ||= !!r.launched;
    }
    this.sessionRunsCache = map; this.sessionRunsDirty = false;
    return map;
  }
  /** A run's status changed (the join reads it): recompute on next use. */
  touchSessionRuns() { this.sessionRunsDirty = true; }
  firstPrompts(sessionId, n = 3) { return this.q.firstPrompts.all(sessionId, n).map((r) => r.text); }

  // ------------------------------------------------------------ hub summaries (typed source references)
  summary(source, refId) { const r = this.q.sumGet.get(source, Number(refId)); return r ? this.summaryItem(r) : null; }
  summaryRow(source, refId) { return this.q.sumGet.get(source, Number(refId)) || null; }
  setSummary(source, refId, { status, summary = null, model = null, error = null, sourceChars = null, attempts = 0 }) {
    // Strictly increasing write times (one writer): a catch-up cursor never misses a write made in the same millisecond.
    const t = Math.max(Date.now(), this.lastSummaryAt + 1); this.lastSummaryAt = t;
    const prev = this.q.sumGet.get(source, Number(refId));
    this.q.sumUpsert.run(source, Number(refId), status, n(summary), n(model), n(error), n(sourceChars), attempts, prev?.created_at ?? t, t);
    return this.summary(source, refId);
  }
  /**
   * Summaries of a run's messages written after the cursor (`since` ms, `sinceId` message id), oldest
   * write first, at most `limit`: lets a client catch up on updates to older messages. `next` is the
   * cursor to pass back (unchanged when nothing is new); `hasMore` says another page is ready now.
   */
  summariesSince(runId, { since = 0, sinceId = 0, limit = 500 } = {}) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 500));
    const t = Number(since) || 0; const id = Number(sinceId) || 0;
    const rows = this.q.sumSinceRun.all(runId, t, t, id, lim + 1);
    const hasMore = rows.length > lim; if (hasMore) rows.length = lim;
    const last = rows[rows.length - 1];
    return { items: rows.map((r) => ({ id: r.ref_id, sessionId: r.session_id, summary: this.summaryItem(r) })), hasMore, next: last ? { since: last.updated_at, sinceId: last.ref_id } : { since: t, sinceId: id } };
  }
  summariesFor(source, ids) {
    const out = new Map(); const list = [...new Set(ids.map(Number).filter(Number.isFinite))];
    for (let i = 0; i < list.length; i += 400) {
      const chunk = list.slice(i, i + 400);
      for (const r of this.db.prepare(`SELECT * FROM message_summaries WHERE source = ? AND ref_id IN (${chunk.map(() => '?').join(',')})`).all(source, ...chunk)) out.set(r.ref_id, r);
    }
    return out;
  }
  summaryItem(r) { return { status: r.status, text: r.summary || undefined, model: r.model || undefined, error: r.error || undefined, attempts: r.attempts, ts: r.updated_at }; }
  runSessions(runId) { return this.q.runSessions.all(runId).map((r) => ({ ...r, launched: !!r.launched })); }
  runRow(runId) { return this.q.runGet.get(runId) || null; }

  // ------------------------------------------------------------ archive reads (paginated)
  /** Messages by session or run, newest page first by default; `before` / `after` are message ids. `decorate(rows)` returns (item, row) => void to add fields (hub summaries). */
  messages({ sessionId = null, runId = null, before = null, after = null, limit = 100, decorate = null }) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 100));
    const where = []; const args = [];
    if (sessionId) { where.push('session_id = ?'); args.push(sessionId); }
    if (runId) { where.push('run_id = ?'); args.push(runId); }
    const num = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
    if (num(before)) { where.push('id < ?'); args.push(Number(before)); }
    if (num(after)) { where.push('id > ?'); args.push(Number(after)); }
    const asc = num(after);
    const rows = this.db.prepare(`SELECT * FROM messages WHERE ${where.join(' AND ') || '1'} ORDER BY id ${asc ? 'ASC' : 'DESC'} LIMIT ?`).all(...args, lim + 1);
    const hasMore = rows.length > lim; if (hasMore) rows.length = lim;
    if (!asc) rows.reverse();
    const total = sessionId && !runId ? this.q.msgCountSession.get(sessionId).c : runId ? this.q.msgCountRun.get(runId).c : null;
    const items = rows.map((r) => this.archiveMessage(r, { listing: true }));
    if (decorate) { const fn = decorate(rows); rows.forEach((r, i) => fn(items[i], r)); }
    return { items, hasMore, total };
  }

  message(id) { const r = this.q.msgGet.get(Number(id)); return r ? this.archiveMessage(r) : null; }
  instructionMeta(id) { return this.q.instructionMeta.get(Number(id)) || null; }
  messageRow(id) { return this.q.msgGet.get(Number(id)) || null; }
  sessionMessageCount(sessionId) { return this.q.msgCountSession.get(sessionId).c; }

  /** In a listing a tool call's archived input/response is shortened (`meta.inputChars` / `meta.responseChars` give the full length); GET /api/messages/:id has them whole. */
  archiveMessage(r, { listing = false } = {}) {
    const meta = parse(r.meta) || undefined;
    if (listing && meta) {
      for (const k of ['input', 'response']) {
        if (typeof meta[k] === 'string' && meta[k].length > LISTING_META_CHARS) { meta[`${k}Chars`] = meta[k].length; meta[k] = meta[k].slice(0, LISTING_META_CHARS); }
      }
    }
    return { id: r.id, sessionId: r.session_id, runId: r.run_id, role: r.run_role, ts: r.ts, kind: r.kind, direction: r.direction || undefined, text: r.text, chars: r.text_chars, meta, transport: r.transport || undefined, deliveredAt: r.delivered_at || undefined, eval: parse(r.eval) || undefined, source: r.source };
  }

  /** Cache entries by run or session, newest page first; `before` / `after` are entry ids (like messages()). */
  transcript({ runId = null, sessionId = null, before = null, after = null, limit = 100, includeMatched = false }) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 100));
    const where = []; const args = [];
    const num = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
    if (runId) { where.push('run_id = ?'); args.push(runId); }
    if (sessionId) { where.push('session_id = ?'); args.push(sessionId); }
    if (!includeMatched) where.push('NOT (source = \'stop-hook\' AND matched_entry_id IS NOT NULL)');
    if (num(before)) { where.push('id < ?'); args.push(Number(before)); }
    const asc = num(after);
    if (asc) { where.push('id > ?'); args.push(Number(after)); }
    const rows = this.db.prepare(`SELECT * FROM transcript_entries WHERE ${where.join(' AND ') || '1'} ORDER BY id ${asc ? 'ASC' : 'DESC'} LIMIT ?`).all(...args, lim + 1);
    const hasMore = rows.length > lim; if (hasMore) rows.length = lim;
    if (!asc) rows.reverse();
    // Paging forwards: Stop copies (possibly already shown) that an entry after the cursor now stands in for.
    const hidden = asc && !includeMatched
      ? this.db.prepare(`SELECT s.id FROM transcript_entries s JOIN transcript_entries t ON s.matched_entry_id = t.id
          WHERE s.source = 'stop-hook' AND t.id > ?${runId ? ' AND s.run_id = ?' : ''}${sessionId ? ' AND s.session_id = ?' : ''}`).all(Number(after), ...(runId ? [runId] : []), ...(sessionId ? [sessionId] : [])).map((r) => r.id)
      : [];
    return {
      hidden,
      items: rows.map((r) => this.transcriptItem(r)),
      hasMore,
      total: runId ? this.q.teCountRun.get(runId).c : null,
    };
  }

  transcriptItem(r) { return { id: r.id, sessionId: r.session_id, agent: r.agent, runId: r.run_id, role: r.run_role, source: r.source, file: r.file, pos: r.line_pos, ts: r.ts, capturedAt: r.captured_at, entryRole: r.entry_role, kind: r.kind, phase: r.phase || undefined, label: r.entry_label || undefined, from: r.prompt_from || undefined, tool: r.tool || undefined, callId: r.call_id || undefined, text: r.text, chars: r.text_chars, isError: !!r.is_error, matchedEntryId: r.matched_entry_id || undefined }; }
  transcriptEntry(id) { const r = this.db.prepare('SELECT * FROM transcript_entries WHERE id = ?').get(Number(id)); return r ? this.transcriptItem(r) : null; }

  // ------------------------------------------------------------ transcript cache
  cursor(sessionId, file) { return this.q.cursorGet.get(sessionId, file) || null; }
  setCursor(c) { this.q.cursorSet.run(c.sessionId, c.file, c.pos, c.size, n(c.ino), c.headLen || 0, n(c.headHash), n(c.lastSig), c.lateQueue ? 1 : 0, Date.now()); }
  /** Returns true when the entry was new (dedup on session + dedup_key). */
  insertTranscriptEntry(e) {
    const r = this.q.teInsert.run(e.sessionId, e.agent, n(e.runId), n(e.runRole), e.source, n(e.file), n(e.pos), e.dedupKey, n(e.ts), Date.now(), n(e.entryRole), n(e.kind), n(e.tool), e.text, e.chars ?? e.text.length, e.isError ? 1 : 0, n(e.callId), n(e.phase), n(e.label), n(e.from));
    return Number(r.changes) > 0;
  }
  matchStopEntries(sessionId) {
    this.tx(() => {
      for (const st of this.q.teStopsUnmatched.all(sessionId)) {
        const prev = this.q.tePrevStop.get(sessionId, st.ts, st.ts, st.id).ts ?? -1;
        const c = this.q.teCandidate.get(sessionId, st.run_id, st.text, prev, st.ts + 5000);
        if (c) this.q.teSetMatch.run(c.id, st.id);
      }
    });
  }
  /** Every run/role this session held, with its interval (unboundAt null while still bound). */
  sessionBindings(sessionId) { return this.q.sessionBindings.all(sessionId); }

  // ------------------------------------------------------------ step executions and artifact revisions
  insertExecution(x) {
    this.q.xInsert.run(x.id, x.runId, x.step, x.role, n(x.sessionId), x.round, x.generation, x.kind, n(x.parentId), x.state, x.startedAt, n(x.endedAt), j(x.completion), j(x.effects), n(x.note));
  }
  /** Only the fields given change (null leaves a field as it is). */
  updateExecution(id, { state = null, endedAt = null, completion = null, effects = null, note = null, evidence = null } = {}) {
    this.q.xUpdate.run(n(state), n(endedAt), j(completion), j(effects), n(note), j(evidence), id);
  }
  execution(id) { const r = this.q.xGet.get(String(id)); return r ? this.toExecution(r) : null; }
  executions(runId) { return this.q.xRun.all(runId).map((r) => this.toExecution(r)); }
  openExecutions() { return this.q.xOpen.all().map((r) => this.toExecution(r)); }
  pendingExecutions() { return this.q.xPending.all().map((r) => this.toExecution(r)); }
  toExecution(r) {
    return { id: r.id, runId: r.run_id, step: r.step, role: r.role, sessionId: r.session_id, round: r.round, generation: r.generation, kind: r.kind, parentId: r.parent_id, state: r.state,
      startedAt: r.started_at, endedAt: r.ended_at, completion: parse(r.completion), effects: parse(r.effects), note: r.note, evidence: parse(r.evidence) };
  }

  // ------------------------------------------------------------ owner review drafts
  reviewDraft(runId, key) { const r = this.q.rdGet.get(runId, key); return r ? { key: r.key, rev: r.rev, data: parse(r.data), client: r.client, updatedAt: r.updated_at } : null; }
  /** Compare-and-swap: the draft moves to rev + 1 only when `rev` is its current revision (0: no draft yet). Returns true when this call wrote it. */
  saveReviewDraft(runId, key, { rev, data, client = null, at = Date.now() }) {
    const r = rev === 0 ? this.q.rdInsert.run(runId, key, data, n(client), at) : this.q.rdUpdate.run(data, n(client), at, runId, key, rev);
    return Number(r.changes) > 0;
  }
  insertArtifact(a) {
    this.q.aInsert.run(a.id, a.runId, n(a.executionId), n(a.step), n(a.role), n(a.sessionId), a.kind, a.schema, a.content, a.hash, a.bytes, a.summary, n(a.parentId), a.source, n(a.messageId), n(a.idempotencyKey), j(a.audit), a.createdAt);
  }
  /** One revision: its metadata, with the stored content (parsed) when `content` is asked for. */
  artifact(id, { content = false } = {}) {
    const r = content ? this.q.aGet.get(String(id)) : this.q.aMeta.get(String(id));
    return r ? this.toArtifact(r) : null;
  }
  artifactByKey(runId, key) { const r = this.q.aByKey.get(runId, String(key)); return r ? this.toArtifact(r) : null; }
  artifacts(runId) { return this.q.aRun.all(runId).map((r) => this.toArtifact(r)); }
  // ------------------------------------------------------------ MCP role identity
  insertEnrollment(e) { this.q.enInsert.run(e.id, n(e.runId), n(e.role), n(e.sessionId), e.generation, e.tokenHash, e.createdAt, e.expiresAt, n(e.agentId), n(e.attemptId)); }
  enrollment(id) { const r = this.q.enGet.get(String(id)); return r ? this.toEnrollment(r) : null; }
  enrollments(runId) { return this.q.enRun.all(runId).map((r) => this.toEnrollment(r)); }
  /** Consume a token once: true when this call used it (false: already used or revoked). */
  useEnrollment(id, { at, sessionId = null, requestId, receipt }) { return Number(this.q.enUse.run(at, n(sessionId), requestId, JSON.stringify(receipt), id).changes) > 0; }
  setEnrollmentSession(id, sessionId) { this.q.enSession.run(sessionId, id); }
  revokeEnrollments(runId, role, reason, at = Date.now()) { return role == null ? Number(this.q.enRevokeRun.run(at, reason, runId).changes) : Number(this.q.enRevoke.run(at, reason, runId, role).changes); }
  toEnrollment(r) { return { id: r.id, runId: r.run_id, role: r.role, agentId: r.agent_id, attemptId: r.attempt_id, sessionId: r.session_id, generation: r.generation, tokenHash: r.token_hash, createdAt: r.created_at, expiresAt: r.expires_at, usedAt: r.used_at, revokedAt: r.revoked_at, reason: r.reason, requestId: r.request_id, receipt: parse(r.receipt) }; }
  insertHandle(h) { this.q.hInsert.run(h.id, n(h.runId), n(h.role), n(h.sessionId), h.generation, n(h.enrollmentId), h.handleHash, h.createdAt, n(h.agentId), n(h.attemptId)); }
  handle(id) { const r = this.q.hGet.get(String(id)); return r ? this.toHandle(r) : null; }
  handles(runId) { return this.q.hRun.all(runId).map((r) => this.toHandle(r)); }
  touchHandle(id, at = Date.now()) { this.q.hTouch.run(at, id); }
  revokeHandles(runId, role, reason, at = Date.now()) { return role == null ? Number(this.q.hRevokeRun.run(at, reason, runId).changes) : Number(this.q.hRevoke.run(at, reason, runId, role).changes); }
  activeHandles() { return this.q.hActive.all(); }
  sessionHandles(sessionId) { return this.db.prepare('SELECT * FROM role_handles WHERE session_id = ? AND revoked_at IS NULL ORDER BY created_at DESC').all(sessionId).map(r => this.toHandle(r)); }
  toHandle(r) { return { id: r.id, runId: r.run_id, role: r.role, agentId: r.agent_id, attemptId: r.attempt_id, sessionId: r.session_id, generation: r.generation, enrollmentId: r.enrollment_id, handleHash: r.handle_hash, createdAt: r.created_at, lastUsedAt: r.last_used_at, revokedAt: r.revoked_at, reason: r.reason }; }
  /** An agent's unused tokens and live handles are revoked together (stop, reissue) or by attempt. Resume gets a fresh enrollment. */
  revokeAgentCredentials(agentId, reason, at = Date.now()) { return Number(this.q.enRevokeAgent.run(at, reason, agentId).changes) + Number(this.q.hRevokeAgent.run(at, reason, agentId).changes); }
  revokeAttemptCredentials(attemptId, reason, at = Date.now()) { return Number(this.q.enRevokeAttempt.run(at, reason, attemptId).changes) + Number(this.q.hRevokeAttempt.run(at, reason, attemptId).changes); }

  // ------------------------------------------------------------ agents, tasks, attempts, deliveries (docs/api.md: Agents)
  /** The whole agent record: indexed columns plus everything else in `data`. Insert and update alike. */
  saveAgent(a) {
    const { id, runtime, role, ownerId, delegatedBy, sessionId, cwd, model, label, state, createdAt, endedAt, ...rest } = a;
    this.q.agUpsert.run(id, runtime, role, ownerId, n(delegatedBy), n(sessionId), cwd, n(model), label, state, createdAt, n(endedAt), JSON.stringify(rest));
  }
  agent(id) { const r = this.q.agGet.get(String(id)); return r ? this.toAgent(r) : null; }
  agents() { return this.q.agAll.all().map((r) => this.toAgent(r)); }
  agentBySession(sessionId) { const r = this.q.agBySession.get(String(sessionId)); return r ? this.toAgent(r) : null; }
  toAgent(r) { return { ...(parse(r.data) || {}), id: r.id, runtime: r.runtime, role: r.role, ownerId: r.owner_id, delegatedBy: r.delegated_by, sessionId: r.session_id, cwd: r.cwd, model: r.model, label: r.label, state: r.state, createdAt: r.created_at, endedAt: r.ended_at }; }
  insertTask(t) { this.q.tkInsert.run(t.id, t.workerId, t.coordinatorId, t.requestId, t.prompt, t.state, t.createdAt); }
  /** Only the fields given change (null leaves a field as it is). */
  updateTask(id, { state = null, result = null, completedAt = null, completionRequestId = null } = {}) { this.q.tkUpdate.run(n(state), n(result), n(completedAt), n(completionRequestId), id); }
  task(id) { const r = this.q.tkGet.get(String(id)); return r ? this.toTask(r) : null; }
  taskByRequest(coordinatorId, requestId) { const r = this.q.tkByRequest.get(coordinatorId, requestId); return r ? this.toTask(r) : null; }
  tasksOfCoordinator(id) { return this.q.tkOfCoordinator.all(id).map((r) => this.toTask(r)); }
  tasksOfWorker(id) { return this.q.tkOfWorker.all(id).map((r) => this.toTask(r)); }
  toTask(r) { return { id: r.id, workerId: r.worker_id, coordinatorId: r.coordinator_id, requestId: r.request_id, prompt: r.prompt, state: r.state, result: r.result, createdAt: r.created_at, completedAt: r.completed_at, completionRequestId: r.completion_request_id }; }
  insertAttempt(a) { this.q.atInsert.run(a.id, a.agentId, a.kind, a.launchId, n(a.pid), n(a.logFile), n(a.command), a.state, n(a.startedAt), n(a.registeredAt), a.reservedAt); }
  updateAttempt(id, { pid = null, logFile = null, command = null, state = null, startedAt = null, registeredAt = null, exitedAt = null, exit = null } = {}) { this.q.atUpdate.run(n(pid), n(logFile), n(command), n(state), n(startedAt), n(registeredAt), n(exitedAt), j(exit), id); }
  attempt(id) { const r = this.q.atGet.get(String(id)); return r ? this.toAttempt(r) : null; }
  attemptByLaunch(launchId) { const r = this.q.atByLaunch.get(String(launchId)); return r ? this.toAttempt(r) : null; }
  attemptsOf(agentId) { return this.q.atOfAgent.all(agentId).map((r) => this.toAttempt(r)); }
  liveAttempts() { return this.q.atLive.all().map((r) => this.toAttempt(r)); }
  toAttempt(r) { return { id: r.id, agentId: r.agent_id, kind: r.kind, launchId: r.launch_id, pid: r.pid, logFile: r.log_file, command: r.command, state: r.state, startedAt: r.started_at, registeredAt: r.registered_at, exitedAt: r.exited_at, exit: parse(r.exit), reservedAt: r.reserved_at }; }
  insertDelivery(d) { this.q.dlInsert.run(d.id, d.toAgentId, d.fromAgentId, n(d.taskId), d.kind, d.text, d.textHash, n(d.sendRequestId), d.acceptedAt, JSON.stringify(d.attempts || [])); }
  updateDelivery(id, { messageId = null, injectedAt = null, consumedAt = null, droppedAt = null, attempts = null } = {}) { this.q.dlUpdate.run(n(messageId), n(injectedAt), n(consumedAt), n(droppedAt), j(attempts), id); }
  delivery(id) { const r = this.q.dlGet.get(String(id)); return r ? this.toDelivery(r) : null; }
  deliveryBySend(fromAgentId, requestId) { const r = this.q.dlBySend.get(fromAgentId, requestId); return r ? this.toDelivery(r) : null; }
  latestTaskUpdate(t) { const r = this.q.dlTaskUpdate.get(t.coordinatorId, t.workerId, t.id); return r ? this.toDelivery(r) : null; }
  pendingDeliveries(toAgentId) { return this.q.dlPending.all(toAgentId).map((r) => this.toDelivery(r)); }
  deliveriesOf(agentId) { return this.q.dlOfAgent.all(agentId, agentId).map((r) => this.toDelivery(r)); }
  agentsWithPendingDeliveries() { return this.q.dlPendingAgents.all().map((r) => r.agentId); }
  toDelivery(r) { return { id: r.id, toAgentId: r.to_agent_id, fromAgentId: r.from_agent_id, taskId: r.task_id, kind: r.kind, text: r.text, textHash: r.text_hash, sendRequestId: r.send_request_id, messageId: r.message_id, acceptedAt: r.accepted_at, injectedAt: r.injected_at, consumedAt: r.consumed_at, droppedAt: r.dropped_at, attempts: parse(r.attempts, []) || [] }; }
  insertProbe(p) { this.q.pInsert.run(p.id, p.runId, p.role, n(p.handleId), p.generation, p.purpose, p.payload, p.hash, p.createdAt, p.expiresAt); }
  probe(id) { const r = this.q.pGet.get(String(id)); return r ? { id: r.id, runId: r.run_id, role: r.role, handleId: r.handle_id, generation: r.generation, purpose: r.purpose, payload: r.payload, hash: r.hash, createdAt: r.created_at, expiresAt: r.expires_at } : null; }
  sweepProbes(now = Date.now()) { return Number(this.q.pSweep.run(now).changes); }

  // ------------------------------------------------------------ collaborations between existing sessions (docs/api.md: Session collaboration)
  /** A session's last saved row, also after it was forgotten: what is left to name a party the hub no longer lists. */
  storedSession(id) { const s = parse(this.q.sessionStored.get(String(id))?.data ?? null); return s && typeof s === 'object' ? { ...s, id } : null; }
  insertAssignment(a) { this.q.saInsert.run(a.id, a.callerId, a.targetId, a.role, a.task, n(a.cwd), j(a.code), a.requestId, a.requestHash, a.createdAt, a.createdAt); this.linkCountsDirty = true; }
  assignment(id) { const r = this.q.saGet.get(String(id)); return r ? this.toAssignment(r) : null; }
  assignmentByRequest(callerId, requestId) { const r = this.q.saByRequest.get(callerId, requestId); return r ? this.toAssignment(r) : null; }
  /** The newest one, when the caller asked for several. */
  openAssignmentBetween(callerId, targetId) { const r = this.q.saOpenBetween.get(callerId, targetId); return r ? this.toAssignment(r) : null; }
  /** Newest first. `sessionId`: either party. `state`: open or released; without one, open ones and those released since `releasedSince`. */
  assignments({ sessionId = null, state = null, releasedSince = 0, limit = 200 } = {}) {
    const where = []; const args = [];
    if (sessionId) { where.push('(caller_id = ? OR target_id = ?)'); args.push(sessionId, sessionId); }
    if (state) { where.push('state = ?'); args.push(state); } else { where.push("(state = 'open' OR released_at >= ?)"); args.push(releasedSince); }
    return this.db.prepare(`SELECT * FROM session_assignments WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...args, limit).map((r) => this.toAssignment(r));
  }
  /** Something about the assignment or its messages changed. Strictly increasing, so a client can tell two copies of the same millisecond apart. */
  touchAssignment(id, at = Date.now()) { this.q.saTouch.run(at, id); }
  /** True when this call released it. */
  releaseAssignment(id, { at, by = null, requestId, reason = null, withdrawn = 0 }) { this.linkCountsDirty = true; return Number(this.q.saRelease.run(at, n(by), requestId, n(reason), withdrawn, id).changes) > 0; }
  toAssignment(r) {
    return { id: r.id, callerId: r.caller_id, targetId: r.target_id, role: r.role, task: r.task, cwd: r.cwd, code: parse(r.code), requestId: r.request_id, requestHash: r.request_hash,
      state: r.state, createdAt: r.created_at, updatedAt: r.updated_at, releasedAt: r.released_at, releasedBy: r.released_by, releaseRequestId: r.release_request_id, releaseReason: r.release_reason, withdrawn: r.withdrawn };
  }
  insertLinkDelivery(d) { this.q.sdInsert.run(d.id, d.assignmentId, d.fromId, d.fromTitle, d.toId, d.kind, d.text, n(d.requestId), n(d.requestHash), n(d.replyTo), d.acceptedAt, n(d.withdrawnAt), n(d.withdrawnReason)); this.linkCountsDirty = true; }
  linkDelivery(id) { const r = this.q.sdGet.get(String(id)); return r ? this.toLinkDelivery(r) : null; }
  linkDeliveryByRequest(assignmentId, fromId, requestId) { const r = this.q.sdByRequest.get(assignmentId, fromId, requestId); return r ? this.toLinkDelivery(r) : null; }
  /** The whole exchange in order, with its texts. */
  linkDeliveries(assignmentId) { return this.q.sdOf.all(assignmentId).map((r) => this.toLinkDelivery(r)); }
  // The rows of the next six come without `text`.
  /** The whole exchange in order, for the views that list every assignment. */
  linkDeliveryMetas(assignmentId) { return this.q.sdMetaOf.all(assignmentId).map((r) => this.toLinkDelivery(r)); }
  firstLinkDelivery(assignmentId) { const r = this.q.sdFirst.get(assignmentId); return r ? this.toLinkDelivery(r) : null; }
  lastLinkDelivery(assignmentId) { const r = this.q.sdLast.get(assignmentId); return r ? this.toLinkDelivery(r) : null; }
  unsentLinkDeliveries(assignmentId) { return this.q.sdUnsentOf.all(assignmentId).map((r) => this.toLinkDelivery(r)); }
  unsentLinkDeliveriesTo(sessionId) { return this.q.sdUnsentTo.all(sessionId).map((r) => this.toLinkDelivery(r)); }
  unansweredLinkRequest(assignmentId, toId) { const r = this.q.sdUnanswered.get(assignmentId, toId); return r ? this.toLinkDelivery(r) : null; }
  /** Not acknowledged yet, oldest first, with their texts: of one assignment, else of every open one. */
  unreadLinkDeliveries(toId, assignmentId = null) { return (assignmentId ? this.q.sdUnreadOf.all(toId, assignmentId) : this.q.sdUnread.all(toId)).map((r) => this.toLinkDelivery(r)); }
  /** Settled messages whose archived copy still looks as if it waited: a crash came between the two writes. */
  staleLinkMessages() { return this.q.sdStaleMessages.all().map((r) => this.toLinkDelivery(r)); }
  setLinkMessage(id, messageId) { this.q.sdMessage.run(messageId, id); }
  // Each step returns true when this call made it.
  routeLinkDelivery(id, transport) { return Number(this.q.sdRoute.run(n(transport), id, n(transport)).changes) > 0; }
  submitLinkDelivery(id, at, transport) { return Number(this.q.sdSubmit.run(at, n(transport), id).changes) > 0; }
  deliverLinkDelivery(id, at, transport) { this.linkCountsDirty = true; return Number(this.q.sdDeliver.run(at, n(transport), id).changes) > 0; }
  acknowledgeLinkDelivery(id, at) { return Number(this.q.sdAcknowledge.run(at, id).changes) > 0; }
  answerLinkDelivery(id, at, answerId) { return Number(this.q.sdAnswer.run(at, answerId, id).changes) > 0; }
  /** The requests this message of the assignment answered are unanswered again. → how many. */
  unanswerLinkDeliveries(assignmentId, answerId) { return Number(this.q.sdUnanswer.run(assignmentId, answerId).changes); }
  /** The same for every request whose answer is withdrawn: rows an earlier version left behind. One statement. */
  unanswerWithdrawnLinkDeliveries() { return Number(this.q.sdUnanswerWithdrawn.run().changes); }
  withdrawLinkDelivery(id, at, reason) { this.linkCountsDirty = true; return Number(this.q.sdWithdraw.run(at, reason, id).changes) > 0; }
  /**
   * sessionId -> { open, total, pending, unsettled }: its assignments on either side, open and ever; the messages of open
   * assignments it has not been handed yet, and those of released ones too. Recomputed after a change, so publishing a
   * session costs a lookup.
   */
  linkCounts() {
    if (!this.linkCountsDirty) return this.linkCountsCache;
    const map = new Map();
    const of = (id) => { let c = map.get(id); if (!c) { c = { open: 0, total: 0, pending: 0, unsettled: 0 }; map.set(id, c); } return c; };
    for (const r of this.q.saCounts.all()) { const c = of(r.id); c.open += r.open; c.total += r.n; }
    for (const r of this.q.sdUnsentCounts.all()) { const c = of(r.id); c.pending = r.open; c.unsettled = r.n; }
    if (!this.inTx) { this.linkCountsCache = map; this.linkCountsDirty = false; } // an open transaction may still roll back
    return map;
  }
  toLinkDelivery(r) {
    return { id: r.id, seq: r.seq, assignmentId: r.assignment_id, fromId: r.from_id, fromTitle: r.from_title, toId: r.to_id, kind: r.kind, ...(r.text === undefined ? {} : { text: r.text }),
      requestId: r.request_id, requestHash: r.request_hash, replyTo: r.reply_to, messageId: r.message_id, acceptedAt: r.accepted_at, submittedAt: r.submitted_at, deliveredAt: r.delivered_at,
      transport: r.transport, acknowledgedAt: r.acknowledged_at, answeredAt: r.answered_at, answeredBy: r.answered_by, withdrawnAt: r.withdrawn_at, withdrawnReason: r.withdrawn_reason };
  }

  // ------------------------------------------------------------ boards (docs/api.md: Boards)
  claimBoardPost(id, key, owner, at) { return Number(this.q.bpClaim.run(key, JSON.stringify(owner), at, id).changes) > 0; }
  boardClaimedPosts(scope, scopeId) { return this.q.bpClaimed.all(scope, scopeId).map(r => this.toBoardPost(r)); }
  releaseBoardClaim(id, key) { return Number(this.q.bpRelease.run(id, key).changes) > 0; }
  releaseBoardClaimsOfHolder(key) { return Number(this.q.bpReleaseHolder.run(key).changes); }
  /** Exact durable binding tuples, not a session or handle generation. Joins the unbind transaction. */
  releaseBoardClaimsOfBindings(bindings) {
    return bindings.reduce((n, b) => n + this.releaseBoardClaimsOfHolder(JSON.stringify(['role', b.runId, b.role, b.sessionId, b.boundAt])), 0);
  }
  finishBoardClaim(id, key, owner, at) { return Number(this.q.bpDone.run(key, JSON.stringify(owner), at, id, key).changes) > 0; }
  /** A retracted task is dropped: its claim is cleared and nobody claims it again. */
  dropBoardTask(id) { return Number(this.q.bpDrop.run(id).changes) > 0; }
  // ---- ratings and confirmations (server/core/board-freshness.mjs)
  upsertBoardVote({ postId, voter, verdict, reason = null, commit = null, at }) { this.q.bvUpsert.run(postId, voter, verdict, n(reason), n(commit), at); }
  setBoardVoteCounts(id, helpful, inaccurate) { this.q.bpCounts.run(helpful, inaccurate, id); }
  setBoardExpiry(id, expiresAt) { this.q.bpExpiry.run(n(expiresAt), id); }
  bumpBoardConfirmationRevision(postId, remote) { this.q.bprBump.run(postId, remote); }
  /** Distinct confirmed commits of one repository of a post, newest confirmation first: the drift baseline candidates. */
  boardConfirmationCommits(postId, remote, limit) { return this.q.bcCommits.all(postId, remote, limit).map((r) => ({ commit: r.commit_id, at: r.at })); }
  // ---- the disposable per-checkout freshness cache: one row per (post, remote, checkout root, captured HEAD, confirmation revision)
  boardCheck({ postId, remote, checkoutRoot, headCommit, confirmationRevision }) { const r = this.q.brcGet.get(postId, remote, checkoutRoot, headCommit, confirmationRevision); return r ? this.toBoardCheck(r) : null; }
  /** Record a view's result and keep the cache at `keep` rows, oldest checks out first. */
  saveBoardCheck({ postId, remote, checkoutRoot, headCommit, confirmationRevision }, result, { at = Date.now(), keep = 2000 } = {}) {
    this.q.brcPut.run(postId, remote, checkoutRoot, headCommit, confirmationRevision, n(result.baselineCommit), n(result.baselineAt), result.state, at, JSON.stringify(result.drift || []), n(result.reason));
    this.q.brcTrim.run(keep);
  }
  toBoardCheck(r) { return { state: r.freshness, reason: r.reason, checkedAt: r.checked_at, baselineCommit: r.baseline_commit, baselineAt: r.baseline_at, drift: parse(r.drift, []) || [] }; }
  // ---- the owner's delete
  /** What deleting a post removes, by table. */
  boardRemovalCounts(id) {
    return { post: this.q.bpGet.get(String(id)) ? 1 : 0, repos: Number(this.q.bprCount.get(id).n), votes: Number(this.q.bvCount.get(id).n), confirmations: Number(this.q.bcCount.get(id).n), checks: Number(this.q.brcCount.get(id).n) };
  }
  /** Remove a post with its repositories, votes, confirmations and cached checks, inside the caller's transaction (dependents first). */
  deleteBoardPost(id) { for (const s of [this.q.brcDelete, this.q.bcDelete, this.q.bvDelete, this.q.bprDelete, this.q.bpDelete]) s.run(id); }
  /** The post row and its repositories, inside the caller's transaction (the post first: the repositories reference it). */
  insertBoardPost(p, repos = []) {
    this.q.bpInsert.run(p.id, p.createdAt, p.authorKey, n(p.requestId), p.scope, n(p.scopeId), p.kind, p.title, p.body, j(p.tags || []), j(p.paths || []), j(p.evidence || []), n(p.supersedes), p.pinned ? 1 : 0,
      n(p.sessionId), n(p.runtime), n(p.agentId), n(p.attemptId), n(p.label), n(p.runId), n(p.role), n(p.taskId), n(p.coordinatorId), n(p.rootCoordinatorId), n(p.cwd), n(p.workspace), n(p.org), n(p.state), n(p.expiresAt));
    for (const r of repos) this.q.bprInsert.run(p.id, r.remote, n(r.root), n(r.main), n(r.branch), n(r.commit));
  }
  boardPost(id) { const r = this.q.bpGet.get(String(id)); return r ? this.toBoardPost(r) : null; }
  boardPostByRequest(authorKey, requestId) { const r = this.q.bpByRequest.get(authorKey, requestId); return r ? this.toBoardPost(r) : null; }
  boardPostRepos(postId) { return this.q.bprOfPost.all(postId).map((r) => this.toBoardRepo(r)); }
  boardVotes(postId) { return this.q.bvOfPost.all(postId).map((r) => ({ voter: r.voter, verdict: r.verdict, reason: r.reason, commit: r.commit_id, at: r.at })); }
  insertBoardConfirmation(c) { this.q.bcInsert.run(c.postId, c.remote, c.commit, c.confirmer, c.at); }
  boardConfirmations(postId, remote) { return this.q.bcOfRepo.all(postId, remote).map((r) => ({ id: r.id, commit: r.commit_id, confirmer: r.confirmer, at: r.confirmed_at })); }
  /** True when this call retracted it (false: already retracted). */
  retractBoardPost(id, { by, reason, at = Date.now() }) { return Number(this.q.bpRetract.run(at, by, reason, id).changes) > 0; }
  /** Compare-and-set: the predecessor takes `successorId` only while it has no successor yet. True when this call set it. */
  supersedeBoardPost(id, successorId, at = Date.now()) { return Number(this.q.bpSupersede.run(successorId, at, id).changes) > 0; }
  /**
   * Posts of one scope, newest first by default; `before` / `after` are `seq` values (`after` pages forwards, ascending,
   * for "what is new since"). Default listings hide retracted, faded and expired posts (`includeFaded`) and superseded
   * ones (`includeSuperseded`). `repoKeys` match a repository's remote, checkout root or main root; `q` is a
   * case-insensitive match on title, body and tags. Path matching and the reader's freshness need the parsed row and
   * the Git view, so Board.list applies them to the rows this returns.
   */
  boardPosts({ scope, scopeId = null, repoKeys = [], workspace = null, kind = null, tag = null, state = null, author = null, q: text = null, after = null, before = null, limit = 20, includeFaded = false, includeSuperseded = false, now = Date.now() }) {
    const lim = Math.max(1, Math.min(50, Number(limit) || 20));
    const like = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
    const where = ['p.scope = ?']; const args = [scope];
    if (scope === 'shared') where.push('p.scope_id IS NULL'); else { where.push('p.scope_id = ?'); args.push(scopeId); }
    where.push("NOT EXISTS (SELECT 1 FROM runs r WHERE p.scope = 'run' AND r.id = p.scope_id AND r.deleted_at IS NOT NULL)");
    const keys = [...new Set(repoKeys.filter((k) => typeof k === 'string' && k))];
    if (keys.length) { const marks = keys.map(() => '?').join(', '); where.push(`EXISTS (SELECT 1 FROM board_post_repos br WHERE br.post_id = p.id AND (br.remote IN (${marks}) OR br.root IN (${marks}) OR br.main IN (${marks})))`); args.push(...keys, ...keys, ...keys); }
    if (workspace) { where.push('p.workspace = ?'); args.push(workspace); }
    if (kind) { where.push('p.kind = ?'); args.push(kind); }
    if (tag) { where.push('EXISTS (SELECT 1 FROM json_each(p.tags) jt WHERE jt.value = ?)'); args.push(tag); }
    if (state) { where.push('p.state = ?'); args.push(state); }
    if (author) { where.push('(p.author_key = ? OR p.label = ?)'); args.push(author, author); }
    if (text) { const pat = `%${like(text)}%`; where.push("(p.title LIKE ? ESCAPE '\\' OR p.body LIKE ? ESCAPE '\\' OR coalesce(p.tags, '') LIKE ? ESCAPE '\\')"); args.push(pat, pat, pat); }
    // Visibility: retracted, faded and expired rows hide unless `includeFaded`; superseded rows hide unless `includeSuperseded`,
    // and when history is asked for it comes whole: a predecessor's later expiry or retraction does not drop it from the chain.
    const visible = 'p.retracted_at IS NULL AND p.faded_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > ?)';
    if (!includeFaded) { where.push(includeSuperseded ? `(p.superseded_by IS NOT NULL OR (${visible}))` : visible); args.push(now); }
    if (!includeSuperseded) where.push('p.superseded_by IS NULL');
    const num = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
    const asc = num(after);
    if (asc) { where.push('p.seq > ?'); args.push(Number(after)); }
    if (num(before)) { where.push('p.seq < ?'); args.push(Number(before)); }
    const rows = this.db.prepare(`SELECT p.* FROM board_posts p WHERE ${where.join(' AND ')} ORDER BY p.seq ${asc ? 'ASC' : 'DESC'} LIMIT ?`).all(...args, lim + 1);
    const hasMore = rows.length > lim; if (hasMore) rows.length = lim;
    return { items: rows.map((r) => this.toBoardPost(r)), hasMore };
  }
  toBoardPost(r) {
    return { id: r.id, seq: r.seq, createdAt: r.created_at, authorKey: r.author_key, requestId: r.request_id, scope: r.scope, scopeId: r.scope_id,
      kind: r.kind, title: r.title, body: r.body, tags: parse(r.tags, []) || [], paths: parse(r.paths, []) || [], evidence: parse(r.evidence, []) || [],
      supersedes: r.supersedes, supersededBy: r.superseded_by, supersededAt: r.superseded_at, pinned: !!r.pinned,
      sessionId: r.session_id, runtime: r.runtime, agentId: r.agent_id, attemptId: r.attempt_id, label: r.label,
      runId: r.run_id, role: r.role, taskId: r.task_id, coordinatorId: r.coordinator_id, rootCoordinatorId: r.root_coordinator_id,
      cwd: r.cwd, workspace: r.workspace, org: r.org,
      state: r.state, claimedBy: r.claimed_by, claimOwner: parse(r.claim_owner), claimedAt: r.claimed_at, doneBy: r.done_by, doneOwner: parse(r.done_owner), doneAt: r.done_at,
      helpful: r.helpful, inaccurate: r.inaccurate, expiresAt: r.expires_at, freshness: r.freshness, fadedAt: r.faded_at,
      retractedAt: r.retracted_at, retractedBy: r.retracted_by, retractReason: r.retract_reason };
  }
  toBoardRepo(r) { return { remote: r.remote, root: r.root, main: r.main, branch: r.branch, commit: r.commit_id, confirmationRevision: r.confirmation_revision }; }

  toArtifact(r) {
    const a = { id: r.id, runId: r.run_id, executionId: r.execution_id, step: r.step, role: r.role, sessionId: r.session_id, kind: r.kind, schema: r.schema, hash: r.hash, bytes: r.bytes, summary: r.summary,
      parentId: r.parent_id, source: r.source, messageId: r.message_id, idempotencyKey: r.idempotency_key || undefined, audit: parse(r.audit) || undefined, createdAt: r.created_at };
    if (r.content !== undefined) a.content = parse(r.content);
    return a;
  }
}
