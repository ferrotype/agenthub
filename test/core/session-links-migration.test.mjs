// The migration for assignments between existing sessions, on disposable databases of the version before it: every
// earlier row stays, only the two tables are added, it applies whole or not at all, and its constraints hold.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Db, MIGRATION_SQL, SCHEMA_VERSION } from '../../server/core/db.mjs';

const NEW_TABLES = ['session_assignments', 'session_deliveries'];
const AT = MIGRATION_SQL.findIndex((sql) => /CREATE TABLE session_assignments/.test(sql)); // the version before it
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);

function fixture(t, { extraSql = '' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-links-migration-'));
  const file = path.join(root, 'hub', 'state.db');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'session-links-migration', root, paths: ['hub/', 'inventory.json'], processes: [], liveHubUsed: false, cleanup: 'Close fixture databases and remove this exact root.' }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // One row of everything a collaboration could be confused with: sessions, messages, a comparison, an agent delivery.
  const rows = {
    sessions: { id: 'claude:upgrade', agent: 'claude', session_id: 'upgrade', data: '{"name":"Existing session"}' },
    messages: { id: 7, session_id: 'claude:upgrade', ts: 3, kind: 'user', text: 'Existing prompt', text_chars: 15, source: 'hook' },
    usage_events: { session_id: 'claude:upgrade', event_key: 'e1', ts: 3, model: 'm', data: '{"input":1}' },
    session_comparisons: { id: 'c1', title: 'Fixture', rev: 1, created_at: 10, updated_at: 10 },
    session_comparison_members: { comparison_id: 'c1', position: 0, session_id: 'claude:upgrade', agent: 'claude', selected_title: 'Existing session', selected_at: 10 },
  };
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys = ON; BEGIN');
    for (const sql of MIGRATION_SQL.slice(0, AT)) db.exec(sql);
    for (const [table, row] of Object.entries(rows)) db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
    if (extraSql) db.exec(extraSql);
    db.exec(`PRAGMA user_version = ${AT}; COMMIT`);
  } finally { db.close(); }
  return { file, rows };
}
const kept = (db, rows) => { for (const [table, row] of Object.entries(rows)) assert.deepEqual(db.prepare(`SELECT ${Object.keys(row).join(',')} FROM ${table}`).all().map((r) => ({ ...r })), [row], `${table} survives unchanged`); };

test('it adds two tables that reference neither sessions nor messages, and stores no process, handle or proof', (t) => {
  assert.ok(AT > 0, 'the migration exists');
  assert.doesNotMatch(MIGRATION_SQL[AT], /REFERENCES (sessions|messages|agents|runs)\b/, 'forgetting a session or losing an archive row leaves the exchange');
  const db = new DatabaseSync(fixture(t).file);
  try {
    const before = tables(db);
    db.exec(MIGRATION_SQL[AT]);
    assert.deepEqual(tables(db), [...before, ...NEW_TABLES].sort());
    const columns = NEW_TABLES.flatMap((name) => db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name));
    assert.deepEqual(columns.filter((c) => /pid|process|handle|proof|token|host|agent/.test(c)), []);
  } finally { db.close(); }
});

test('a database of the version before upgrades with its rows intact, and reopening changes nothing', (t) => {
  const f = fixture(t);
  let upgraded = null;
  for (let open = 0; open < 2; open++) {
    const db = new Db(f.file);
    try {
      assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.deepEqual(tables(db.db), upgraded ??= tables(db.db));
      for (const name of NEW_TABLES) assert.equal(db.db.prepare(`SELECT count(*) AS n FROM ${name}`).get().n, 0);
      kept(db.db, f.rows);
      assert.deepEqual(db.db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { db.close(); }
  }
});

test('it runs in one transaction: a conflict rolls it back and leaves the version before exactly as it was', (t) => {
  // A stray object with the name of its last index makes it fail after both tables were created.
  const f = fixture(t, { extraSql: 'CREATE TABLE session_deliveries_unsent (x INTEGER);' });
  assert.throws(() => new Db(f.file), /session_deliveries_unsent/);
  const db = new DatabaseSync(f.file);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, AT);
    assert.deepEqual(tables(db).filter((name) => NEW_TABLES.includes(name)), []);
    kept(db, f.rows);
  } finally { db.close(); }
});

test('the constraints hold: one assignment per caller and request, one message per sender and request, nobody assigned to itself, nothing both delivered and withdrawn', (t) => {
  const db = new Db(fixture(t).file);
  try {
    const a = { id: 'sa1', callerId: 'codex:a', targetId: 'claude:b', role: 'review', task: 'T', requestId: 'r', requestHash: 'h', createdAt: 5 };
    const d = { id: 'sd1', assignmentId: 'sa1', fromId: 'codex:a', fromTitle: 'A', toId: 'claude:b', kind: 'update', text: 'T', requestId: 'r', requestHash: 'h', acceptedAt: 5 };
    db.insertAssignment(a); db.insertLinkDelivery(d);
    assert.throws(() => db.insertAssignment({ ...a, id: 'sa2' }), /UNIQUE/);
    assert.throws(() => db.insertAssignment({ ...a, id: 'sa2', requestId: 'r2', targetId: 'codex:a' }), /CHECK/);
    assert.throws(() => db.db.exec("UPDATE session_assignments SET state = 'released'"), /CHECK/, 'a release has a time');
    assert.throws(() => db.insertLinkDelivery({ ...d, id: 'sd2' }), /UNIQUE/);
    assert.throws(() => db.insertLinkDelivery({ ...d, id: 'sd2', assignmentId: 'sa9' }), /FOREIGN KEY/);
    db.insertAssignment({ ...a, id: 'sa2', callerId: 'codex:c' }); // another caller's request ids are its own
    db.insertLinkDelivery({ ...d, id: 'sd2', fromId: 'claude:b', toId: 'codex:a' }); // and so are the other party's

    assert.equal(db.deliverLinkDelivery('sd1', 9, 'mailbox'), true);
    assert.equal(db.deliverLinkDelivery('sd1', 10, 'stop-hook'), false, 'each step applies once');
    assert.equal(db.withdrawLinkDelivery('sd1', 10, 'released'), false, 'what was handed over cannot be taken back');
    assert.throws(() => db.db.exec("UPDATE session_deliveries SET withdrawn_at = 10 WHERE id = 'sd1'"), /CHECK/);
    assert.deepEqual([db.linkDelivery('sd1').deliveredAt, db.linkDelivery('sd1').transport], [9, 'mailbox']);
    assert.equal(db.withdrawLinkDelivery('sd2', 11, 'released'), true);
    assert.deepEqual(['deliverLinkDelivery', 'submitLinkDelivery', 'acknowledgeLinkDelivery', 'answerLinkDelivery'].map((step) => db[step]('sd2', 12, 'x')), [false, false, false, false], 'nothing happens to a message that was taken back');
  } finally { db.close(); }
});
