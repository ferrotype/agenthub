/** Retain recorded commit context before retiring legacy source copies. No Git writes or source snapshots. */
import path from 'node:path';

const parse = text => { try { return JSON.parse(text); } catch { return null; } };
const sha = value => typeof value === 'string' && /^[a-f\d]{40,64}$/i.test(value);
const table = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

/** These are context refs, never a claim that the old copied/uncommitted source matched HEAD. */
export function legacyGitReferences(row) {
  const m = typeof row.manifest === 'string' ? parse(row.manifest) : row.manifest;
  const cwd = m?.workspace?.repo?.root || row.path;
  const commit = m?.head?.commit;
  const baseCommit = sha(m?.base?.commit) ? m.base.commit : m?.scope?.ref;
  if (!sha(commit) || !sha(baseCommit) || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  return { cwd, repository: m.workspace?.repo?.main || cwd, branch: m.head.branch || 'HEAD', base: m.base?.ref || baseCommit, commit, baseCommit,
    snapshotId: row.id, sourceKind: 'legacy-commit-context', exactReviewedSource: false,
    sourceNote: 'Recorded Git commit context only. The legacy review used copied workspace source, which may have included uncommitted changes; these commits do not reconstruct or certify that reviewed source.' };
}

/** Raw DatabaseSync; caller owns the transaction so reference preservation and retirement are atomic. Idempotent. */
export function preserveLegacyGitReferences(db) {
  const report = { snapshotsWithGit: 0, executionsUpdated: 0, runsUpdated: 0 };
  if (!table(db, 'workspace_snapshots')) return report;
  const snapshots = new Map();
  const byExecution = new Map(), byRun = new Map();
  for (const row of db.prepare('SELECT id, run_id, execution_id, path, manifest FROM workspace_snapshots').all()) {
    const refs = legacyGitReferences(row);
    if (refs) {
      const source = { row, refs }; snapshots.set(row.id, source);
      if (row.execution_id) byExecution.set(row.execution_id, source);
      if (!byRun.has(row.run_id)) byRun.set(row.run_id, []);
      byRun.get(row.run_id).push(source);
    }
  }
  report.snapshotsWithGit = snapshots.size;
  if (!snapshots.size) return report;
  if (table(db, 'step_executions')) {
    const columns = db.prepare('PRAGMA table_info(step_executions)').all().map(c => c.name);
    const rows = db.prepare(`SELECT id, run_id, effects${columns.includes('evidence') ? ', evidence' : ''} FROM step_executions`).all();
    const update = db.prepare('UPDATE step_executions SET effects = ? WHERE id = ?');
    for (const execution of rows) {
      const evidence = parse(execution.evidence);
      const source = snapshots.get(evidence?.snapshotId) || byExecution.get(execution.id);
      if (!source || source.row.run_id !== execution.run_id) continue;
      const effects = parse(execution.effects) || {};
      if (effects.legacyGit) continue;
      effects.legacyGit = source.refs;
      update.run(JSON.stringify(effects), execution.id); report.executionsUpdated++;
    }
  }
  if (table(db, 'runs')) {
    const update = db.prepare('UPDATE runs SET data = ? WHERE id = ?');
    for (const row of db.prepare('SELECT id, data FROM runs').all()) {
      const run = parse(row.data); if (!run) continue;
      let changed = false;
      const history = Array.isArray(run.history) ? run.history : (run.history = []);
      for (const { row: source, refs } of byRun.get(row.id) || []) {
        const entries = history.filter(h => h.snapshot === source.id || h.snapshotId === source.id);
        if (!entries.length) { history.push({ event: 'legacy-git-context', snapshot: source.id, ...(source.execution_id ? { execution: source.execution_id } : {}), legacyGit: refs, note: refs.sourceNote }); changed = true; }
        else for (const entry of entries) if (!entry.legacyGit) { entry.legacyGit = refs; changed = true; }
      }
      if (changed) { update.run(JSON.stringify(run), row.id); report.runsUpdated++; }
    }
  }
  return report;
}
