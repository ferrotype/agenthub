import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Db, MIGRATION_SQL, SCHEMA_VERSION } from '../../server/core/db.mjs';
import { legacyGitReferences, preserveLegacyGitReferences } from '../../server/integrations/legacy-git.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-git-migration-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.db'), db = new DatabaseSync(file);
  for (const sql of MIGRATION_SQL.slice(0, 12)) db.exec(sql);
  db.exec('PRAGMA user_version = 12');
  const run = { id: 'run', history: [{ event: 'snapshot', execution: 'review', snapshot: 'copy' }], artifacts: { reviews: [{ reviewedCommit: null }] } };
  db.prepare('INSERT INTO runs (id, flow_id, status, created_at, flow_snapshot, data) VALUES (?,?,?,?,?,?)').run('run', 'implement-review', 'done', 1, '{}', JSON.stringify(run));
  for (const [id, snapshot] of [['review', 'copy'], ['repair', 'copy'], ['unrecoverable', 'non-git']]) {
    db.prepare('INSERT INTO step_executions (id, run_id, step, role, round, generation, kind, state, started_at, effects, evidence) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, 'run', 'review', 'reviewer', 1, 1, 'visit', 'completed', 1, '{"state":"done"}', JSON.stringify({ snapshotId: snapshot }));
  }
  const manifest = { workspace: { repo: { root: '/repo', main: '/repo' } }, head: { commit: 'b'.repeat(40), branch: 'feature' }, scope: { ref: 'b'.repeat(40) }, base: { kind: 'commit', commit: 'a'.repeat(40), ref: 'main' }, files: [{ path: 'dirty', after: { hash: 'workspace-content' } }] };
  const insert = db.prepare('INSERT INTO workspace_snapshots (id,run_id,execution_id,path,kind,state,files,bytes,manifest,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  insert.run('copy', 'run', 'review', '/repo', 'git', 'complete', 1, 3, JSON.stringify(manifest), 1);
  insert.run('non-git', 'run', 'unrecoverable', '/folder', 'files', 'complete', 1, 3, '{"head":null}', 1);
  return { file, db };
}

test('legacy Git migration keeps commit refs on original and inherited reviews, idempotently, without claiming copied source equals HEAD', t => {
  const f = fixture(t); f.db.close();
  const upgraded = new Db(f.file); t.after(() => upgraded.close());
  assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  for (const id of ['review', 'repair']) {
    const effects = JSON.parse(upgraded.db.prepare('SELECT effects FROM step_executions WHERE id = ?').get(id).effects);
    assert.equal(effects.state, 'done'); assert.equal(effects.git, undefined); assert.equal(effects.legacyGit.commit, 'b'.repeat(40));
    assert.equal(effects.legacyGit.baseCommit, 'a'.repeat(40)); assert.equal(effects.legacyGit.exactReviewedSource, false);
  }
  assert.equal(JSON.parse(upgraded.db.prepare("SELECT effects FROM step_executions WHERE id='unrecoverable'").get().effects).legacyGit, undefined);
  const run = JSON.parse(upgraded.db.prepare('SELECT data FROM runs').get().data);
  assert.equal(run.git, undefined); assert.equal(run.artifacts.reviews[0].reviewedCommit, null); assert.equal(run.history[0].legacyGit.commit, 'b'.repeat(40));
  assert.equal(upgraded.db.prepare('SELECT count(*) n FROM workspace_snapshots').get().n, 2, 'migration preserves old rows for optional cleanup');
  upgraded.db.exec('BEGIN IMMEDIATE'); const report = preserveLegacyGitReferences(upgraded.db); upgraded.db.exec('COMMIT');
  assert.deepEqual(report, { snapshotsWithGit: 1, executionsUpdated: 0, runsUpdated: 0 });
});

test('legacy Git references fall back to a valid scope commit when the original base is unavailable', () => {
  for (const base of [undefined, { commit: 'main' }, { commit: '' }]) {
    const manifest = { head: { commit: 'b'.repeat(40) }, scope: { ref: 'a'.repeat(40) }, base };
    assert.equal(legacyGitReferences({ id: 'copy', path: '/repo', manifest }).baseCommit, 'a'.repeat(40));
    assert.equal(legacyGitReferences({ id: 'copy', path: '/repo', manifest: { ...manifest, scope: { ref: 'HEAD' } } }), null);
  }
});

test('legacy Git migration rolls back all reference writes and schema version on failure', t => {
  const f = fixture(t);
  f.db.exec("CREATE TRIGGER fail_legacy_refs BEFORE UPDATE OF effects ON step_executions WHEN NEW.id='repair' BEGIN SELECT RAISE(ABORT, 'fixture migration error'); END"); f.db.close();
  assert.throws(() => new Db(f.file), /fixture migration error/);
  const verify = new DatabaseSync(f.file); t.after(() => verify.close());
  assert.equal(verify.prepare('PRAGMA user_version').get().user_version, 12);
  for (const row of verify.prepare('SELECT effects FROM step_executions').all()) assert.equal(JSON.parse(row.effects).legacyGit, undefined);
  assert.equal(JSON.parse(verify.prepare('SELECT data FROM runs').get().data).history[0].legacyGit, undefined);
  assert.equal(verify.prepare('SELECT count(*) n FROM workspace_snapshots').get().n, 2);
});
