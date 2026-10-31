// Compatibility with the schema deployed by PR #22 before delegation was merged.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Db, MIGRATION_SQL, SCHEMA_VERSION } from '../../server/core/db.mjs';

// Keep the already-published migration independent of the current migration array.
const USAGE_V9 = `CREATE TABLE usage_events (
     session_id TEXT NOT NULL, event_key TEXT NOT NULL, ts INTEGER, model TEXT, run_id TEXT, role TEXT, data TEXT NOT NULL,
     PRIMARY KEY(session_id, event_key));
   CREATE INDEX usage_events_run ON usage_events(run_id);
   CREATE TABLE usage_cursors (session_id TEXT NOT NULL, file TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(session_id,file));`;

function fixture(t, version = 9) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-pr21-usage-upgrade-'));
  const file = path.join(root, 'hub', 'state.db');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({
    task: 'pr21-usage-upgrade', root, paths: ['hub/', 'inventory.json'], processes: [],
    sessions: ['claude:upgrade'], runs: ['upgrade-run'], flows: ['upgrade-flow'], worktrees: [],
    liveHubUsed: false, cleanup: 'Close fixture databases and remove this exact root.',
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = new DatabaseSync(file);
  const rows = {
    runs: { id: 'upgrade-run', flow_id: 'upgrade-flow', status: 'done', created_at: 1,
      flow_snapshot: JSON.stringify({ id: 'upgrade-flow', roles: { worker: {} }, steps: [] }), data: '{}' },
    sessions: { id: 'claude:upgrade', agent: 'claude', session_id: 'upgrade', data: '{"name":"Existing session"}' },
    messages: { id: 1, session_id: 'claude:upgrade', ts: 2, kind: 'assistant', text: 'Existing message', text_chars: 16, source: 'hook' },
    review_drafts: { run_id: 'upgrade-run', key: 'draft', rev: 3, data: '{"body":"Existing draft"}', updated_at: 4 },
    enrollments: { id: 'upgrade-enrollment', run_id: 'upgrade-run', role: 'worker', session_id: 'claude:upgrade',
      generation: 2, token_hash: 'fixture-token-hash', created_at: 1, expires_at: 9e15, used_at: 2,
      request_id: 'connect-request', receipt: '{"handle":"fixture-receipt"}' },
    role_handles: { id: 'upgrade-handle', run_id: 'upgrade-run', role: 'worker', session_id: 'claude:upgrade',
      generation: 2, enrollment_id: 'upgrade-enrollment', handle_hash: 'fixture-handle-hash', created_at: 2, last_used_at: 3 },
    preflight_probes: { id: 'upgrade-probe', run_id: 'upgrade-run', role: 'worker', handle_id: 'upgrade-handle', generation: 2,
      purpose: 'preflight', payload: 'fixture', hash: 'fixture-hash', created_at: 3, expires_at: 9e15 },
    usage_events: { session_id: 'claude:upgrade', event_key: 'existing-event', ts: 3, model: 'fixture-model',
      run_id: 'upgrade-run', role: 'worker', data: '{"input":12,"output":7,"total":19}' },
    usage_cursors: { session_id: 'claude:upgrade', file: '/fixture/transcript.jsonl', data: '{"pos":1234,"size":1234}' },
  };
  if (version < 8) delete rows.review_drafts;
  if (version < 9) { delete rows.usage_events; delete rows.usage_cursors; }
  try {
    db.exec('PRAGMA foreign_keys = ON; BEGIN');
    for (const sql of MIGRATION_SQL.slice(0, Math.min(version, 8))) db.exec(sql);
    if (version >= 9) db.exec(USAGE_V9);
    for (const [table, row] of Object.entries(rows)) {
      db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
    }
    db.exec(`PRAGMA user_version = ${version}; COMMIT`);
  } finally { db.close(); }
  return { file, rows };
}

function preserved(db, rows) {
  for (const [table, row] of Object.entries(rows)) {
    const saved = db.prepare(`SELECT ${Object.keys(row).join(',')} FROM ${table}`).all();
    assert.deepEqual(saved.map(r => ({ ...r })), [row], `${table} survives unchanged`);
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

test('usage migration 9 remains exactly the SQL published by PR #22', () => {
  assert.equal(MIGRATION_SQL[8], USAGE_V9);
});

test('main version 9 upgrades to delegation with usage, flow identity and history intact, including reopen', t => {
  const f = fixture(t);
  for (let open = 0; open < 2; open++) {
    const db = new Db(f.file);
    try {
      assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      preserved(db.db, f.rows);
      for (const table of ['agents', 'agent_tasks', 'agent_attempts', 'agent_deliveries']) {
        assert.equal(db.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
      }
      assert.ok(db.db.prepare('PRAGMA table_info(agent_deliveries)').all().some(c => c.name === 'dropped_at'));
      assert.equal(db.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    } finally { db.close(); }
  }
});

test('version 6 upgrades through review, usage and delegation without changing existing flow credentials', t => {
  const f = fixture(t, 6);
  const db = new Db(f.file);
  try {
    assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    preserved(db.db, f.rows);
    for (const table of ['workspace_snapshots', 'review_drafts', 'usage_events', 'usage_cursors', 'agents']) {
      assert.equal(db.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
    }
  } finally { db.close(); }
});

test('delegation migration rolls back a failed credential rebuild and preserves the version-9 usage schema', t => {
  const f = fixture(t);
  // Exercise migrate() with an inspectable connection when it throws.
  const db = Object.create(Db.prototype);
  db.file = f.file; db.db = new DatabaseSync(f.file); db.inTx = false; db.afterCommit = [];
  try {
    db.db.exec("PRAGMA foreign_keys = OFF; UPDATE role_handles SET enrollment_id = 'missing'; PRAGMA foreign_keys = ON");
    assert.throws(() => db.migrate(), /migration 10 leaves 1 row\(s\) of role_handles with a dangling reference.*rolled back/);
    assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, 9);
    assert.equal(db.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('agents','agent_tasks','agent_attempts','agent_deliveries','enrollments_v10','role_handles_v10')").get().n, 0);
    assert.equal(db.db.prepare('PRAGMA table_info(enrollments)').all().find(c => c.name === 'run_id').notnull, 1);
    db.db.exec("UPDATE role_handles SET enrollment_id = 'upgrade-enrollment'");
    preserved(db.db, f.rows);
    db.migrate();
    assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    preserved(db.db, f.rows);
  } finally { db.close(); }
});
