/** Optional, scoped removal of the retired source copies. Preview is the default. */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { preserveLegacyGitReferences } from '../server/integrations/legacy-git.mjs';

export function cleanupSourceSnapshots(home, { apply = false } = {}) {
  const root = fs.realpathSync(home);
  for (const rel of ['state.db', 'artifacts']) {
    const file = path.join(root, rel);
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error(`Refusing a symlink: ${file}`);
  }
  const database = path.join(root, 'state.db');
  if (!fs.existsSync(database) || !fs.statSync(database).isFile()) throw new Error(`An existing state.db is required: ${database}`);
  const db = new DatabaseSync(database, { readOnly: !apply });
  const blobRoot = path.join(root, 'artifacts', 'blobs');
  const files = [];
  const visit = dir => {
    if (!fs.existsSync(dir)) return;
    if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) throw new Error(`Refusing a non-directory or symlink: ${dir}`);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) visit(file);
      else if (e.isFile() || e.isSymbolicLink()) files.push({ path: file, bytes: fs.lstatSync(file).size });
      else throw new Error(`Unexpected file type in source blob store: ${file}`);
    }
  };
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    visit(blobRoot);
    const table = name => !!db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', name);
    const tables = ['workspace_snapshots','blob_refs'].filter(table);
    const rows = Object.fromEntries(tables.map(t => [t, db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n]));
    const report = { home: root, apply, tables: rows, directory: blobRoot, files, bytes: files.reduce((n, f) => n + f.bytes, 0) };
    if (apply) {
      db.exec('BEGIN IMMEDIATE');
      try { report.preserved = preserveLegacyGitReferences(db); for (const t of tables) db.exec(`DELETE FROM ${t}`); db.exec('COMMIT'); }
      catch (err) { db.exec('ROLLBACK'); throw err; }
      // Only the dedicated source-blob directory, never artifact revisions or message archives.
      fs.rmSync(blobRoot, { recursive: true, force: true });
    }
    return report;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2); const i = args.indexOf('--home'); const home = i < 0 ? null : args[i + 1];
  if (!home || args.some((a, n) => a !== '--home' && n !== i + 1 && a !== '--apply')) {
    console.error('Usage: node cli/cleanup-source-snapshots.mjs --home <AgentHub home> [--apply]\nPreview lists exactly the retired tables and source files. Stop older hub versions before applying.');
    process.exitCode = 1;
  } else console.log(JSON.stringify(cleanupSourceSnapshots(home, { apply: args.includes('--apply') }), null, 2));
}
