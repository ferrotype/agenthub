import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(ROOT, 'cli/agenthub.mjs');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-instruction-' "));
  const file = path.join(root, 'archive.db');
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'public-instruction-cli', root, paths: ['archive.db', 'inventory.json'], sessions: ['fixture-session', 'other-session'], processes: [], liveHubUsed: false, cleanup: 'Close the database and remove this exact root.' }));
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, direction TEXT, text TEXT)');
  const text = '🟢é'.repeat(9000) + '\nFINAL REQUIREMENT';
  const put = db.prepare('INSERT INTO messages VALUES (?,?,?,?)');
  put.run(1, 'fixture-session', 'in', text); put.run(2, 'fixture-session', 'in', 'Second instruction'); put.run(3, 'other-session', 'in', 'Other session');
  db.close();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const call = (args = []) => spawnSync(process.execPath, [CLI, 'instruction', 'read', '--db', file, '--session', 'fixture-session', '--ids', '1,2', ...args], { encoding: 'utf8', env: { ...process.env, AGENTHUB_HOME: path.join(root, 'never-created') } });
  return { root, file, text: text + '\n\nSecond instruction', call };
}

test('public instruction reader preserves Unicode chunks and opens an existing archive without migrations or a hub', t => {
  const f = fixture(t); const before = fs.readFileSync(f.file);
  const all = f.call(); assert.equal(all.status, 0); assert.equal(all.stdout, f.text);
  const a = f.call(['--offset', '0', '--limit', '12000']); const b = f.call(['--offset', '12000']);
  assert.equal(a.status, 0); assert.equal(b.status, 0); assert.equal(a.stdout + b.stdout, f.text);
  assert.deepEqual(fs.readFileSync(f.file), before, 'the schema-zero archive stays byte-for-byte unchanged');
  assert.equal(fs.existsSync(path.join(f.root, 'never-created')), false, 'reading cannot create the hub home or start its database');
});

test('public instruction reader fails atomically for a missing or wrong-session message and invalid arguments', t => {
  const f = fixture(t);
  const base = ['instruction', 'read', '--db', f.file, '--session', 'fixture-session'];
  for (const args of [ ['--ids', '1,999'], ['--ids', '1,3'], ['--ids', '1', '--offset', '-1'], ['--ids', '1', '--offset', '9007199254740992'], ['--ids', '1', '--ids', '2'] ]) {
    const r = spawnSync(process.execPath, [CLI, ...base, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 1); assert.equal(r.stdout, ''); assert.match(r.stderr, /agenthub:/);
  }
});

test('previous standalone reader commands retain the same output through the shared implementation', t => {
  const f = fixture(t);
  const old = spawnSync(process.execPath, [path.join(ROOT, 'server/core/read-instruction.mjs'), '--db', f.file, '--session', 'fixture-session', '--ids', '1,2'], { encoding: 'utf8' });
  assert.equal(old.status, 0); assert.equal(old.stdout, f.text);
});
