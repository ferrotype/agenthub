// Migration 15 (session comparisons) on disposable version 14 databases: the upgrade keeps every earlier row, adds only
// the comparison tables, survives a reopen, and rolls back whole when it cannot apply.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Db, MIGRATION_SQL, SCHEMA_VERSION } from '../../server/core/db.mjs';

const V14 = 14;
const NEW_TABLES = ['session_comparison_members', 'session_comparisons'];

function fixture(t, { extraSql = '' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-comparison-migration-'));
  const file = path.join(root, 'hub', 'state.db');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({
    task: 'session-comparison-migration-15', root, paths: ['hub/', 'inventory.json'], processes: [],
    sessions: ['claude:upgrade', 'codex:upgrade'], runs: ['upgrade-run'], flows: ['upgrade-flow'], worktrees: [],
    liveHubUsed: false, cleanup: 'Close fixture databases and remove this exact root.',
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = {
    sessions: { id: 'claude:upgrade', agent: 'claude', session_id: 'upgrade', data: '{"name":"Existing session"}' },
    runs: { id: 'upgrade-run', flow_id: 'upgrade-flow', status: 'done', created_at: 1, flow_snapshot: '{"id":"upgrade-flow","roles":{},"steps":[]}', data: '{}' },
    run_sessions: { run_id: 'upgrade-run', role: 'worker', session_id: 'claude:upgrade', bound_at: 2 },
    messages: { id: 7, session_id: 'claude:upgrade', ts: 3, kind: 'user', text: 'Existing prompt', text_chars: 15, source: 'hook' },
    transcript_entries: { session_id: 'codex:upgrade', agent: 'codex', source: 'transcript', dedup_key: 'k1', captured_at: 4, text: 'entry', text_chars: 5, phase: 'final', entry_label: 'x', prompt_from: 'user' },
    usage_events: { session_id: 'claude:upgrade', event_key: 'e1', ts: 3, model: 'm', data: '{"input":1}' },
  };
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys = ON; BEGIN');
    for (const sql of MIGRATION_SQL.slice(0, V14)) db.exec(sql);
    for (const [table, row] of Object.entries(rows)) db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
    if (extraSql) db.exec(extraSql);
    db.exec(`PRAGMA user_version = ${V14}; COMMIT`);
  } finally { db.close(); }
  return { file, rows };
}

const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);

test('migration 15 adds only the comparison tables', (t) => {
  assert.match(MIGRATION_SQL[V14], /CREATE TABLE session_comparisons/);
  assert.doesNotMatch(MIGRATION_SQL[V14], /REFERENCES (sessions|messages|runs)\b/, 'a comparison references none of the recorded data');
  const db = new DatabaseSync(fixture(t).file);
  try {
    const before = tables(db);
    db.exec(MIGRATION_SQL[V14]);
    assert.deepEqual(tables(db), [...before, ...NEW_TABLES].sort());
  } finally { db.close(); }
});

test('a version 14 database upgrades with its rows intact, and reopening changes nothing', (t) => {
  const f = fixture(t);
  const before = new DatabaseSync(f.file);
  const oldTables = tables(before);
  before.close();
  let upgraded = null;
  for (let open = 0; open < 2; open++) {
    const db = new Db(f.file);
    try {
      assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      const names = tables(db.db); // later migrations add their own
      for (const name of [...oldTables, ...NEW_TABLES]) assert.ok(names.includes(name), `${name} exists`);
      assert.deepEqual(names, upgraded ??= names, 'reopening adds nothing');
      for (const [table, row] of Object.entries(f.rows)) {
        const got = db.db.prepare(`SELECT ${Object.keys(row).join(',')} FROM ${table}`).all().map((r) => ({ ...r }));
        assert.deepEqual(got, [row], `${table} survives unchanged`);
      }
      for (const table of NEW_TABLES) assert.equal(db.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
      assert.deepEqual(db.db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { db.close(); }
  }
});

test('deleting a comparison cascades to its members only, and a session or run row can go without touching it', (t) => {
  const f = fixture(t);
  const db = new Db(f.file);
  try {
    db.db.exec(`INSERT INTO session_comparisons VALUES ('c1', 'Fixture', 1, 10, 10);
      INSERT INTO session_comparison_members (comparison_id, position, session_id, agent, selected_title, selected_at, start_message_id, start_ts)
        VALUES ('c1', 0, 'claude:upgrade', 'claude', 'Existing session', 10, 7, 3), ('c1', 1, 'codex:gone', 'codex', 'Gone', 10, NULL, NULL);`);
    // The recorded data may go independently: no reference holds it.
    db.db.exec("DELETE FROM run_sessions; DELETE FROM runs; DELETE FROM messages WHERE id = 7; UPDATE sessions SET forgotten_at = 11");
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM session_comparison_members').get().n, 2);
    db.db.exec("DELETE FROM session_comparisons WHERE id = 'c1'");
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM session_comparison_members').get().n, 0);
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM sessions').get().n, 1);
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM usage_events').get().n, 1);
  } finally { db.close(); }
});

test('migration 15 runs in one transaction: a conflict rolls it back and leaves version 14 exactly as it was', (t) => {
  // A stray object with the name of the migration's last statement makes it fail after its first tables were created.
  const f = fixture(t, { extraSql: 'CREATE TABLE session_comparison_members_session (x INTEGER);' });
  assert.throws(() => new Db(f.file), /session_comparison_members_session/);
  const db = new DatabaseSync(f.file);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, V14);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'session_comparison%'").all().map((r) => r.name);
    assert.deepEqual(names, ['session_comparison_members_session'], 'no comparison table is left behind');
    for (const table of Object.keys(f.rows)) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 1, `${table} kept`);
  } finally { db.close(); }
});
