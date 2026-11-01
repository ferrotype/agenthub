/** Bounded read-only Git context for the commit handed to a review execution. */
import path from 'node:path';
import { gitBytes, repoIdentity, changesSince, blobAt, resolveCommit } from '../../integrations/git.mjs';

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const number = (query, key, fallback, max) => {
  const text = query.get(key); if (text == null) return fallback;
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < 1 || n > max) throw fail(400, 'invalid_range', `Invalid ${key}`);
  return n;
};

export async function gitReviewContext(hub, run, kind, query) {
  try {
    const executionId = query.get('execution');
    const x = executionId ? hub.flows.execution(run.id, executionId) : null;
    const git = x ? x.effects?.git : run.git;
    if (!git?.commit || !git.baseCommit) throw fail(404, 'source_unavailable', 'Historical source unavailable: this review has no recorded Git handoff. Its text and findings remain available.');
    const repo = await repoIdentity(git.cwd);
    if (!repo || !await resolveCommit(git.cwd, git.commit) || !await resolveCommit(git.cwd, git.baseCommit)) throw fail(404, 'source_unavailable', 'Historical source unavailable: the checkout or recorded Git commits are no longer available.');
    const merge = await gitBytes(['merge-base', git.baseCommit, git.commit], git.cwd, { timeoutMs: 10_000 });
    const baseCommit = merge.bytes.toString('utf8').trim();
    if (!/^[a-f\d]{40,64}$/.test(baseCommit)) throw fail(404, 'source_unavailable', 'The Git branches have no available common ancestor.');
    const meta = { ...git, executionId, diffBase: baseCommit };
    const status = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange', U: 'unmerged' };
    if (kind === 'files') {
      const [{ entries, truncated }, stats] = await Promise.all([
        changesSince(git.cwd, baseCommit, { head: git.commit }),
        gitBytes(['diff', '--numstat', '-z', '-M', '--relative', '--no-ext-diff', '--no-textconv', baseCommit, git.commit, '--', '.'], git.cwd, { limit: 4 << 20 }),
      ]);
      const rows = stats.bytes.toString('utf8').split('\0'); rows.pop(); // discard a partial final record if bounded
      const counts = new Map();
      for (let i = 0; i < rows.length; i++) {
        const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(rows[i]); if (!m) continue;
        // -z renames have an empty path followed by old and new NUL-delimited paths.
        let file = m[3]; if (!file) { i++; file = rows[++i]; }
        if (file === undefined) break;
        const binary = m[1] === '-' || m[2] === '-';
        counts.set(file, { binary, lines: binary ? null : { added: Number(m[1]), removed: Number(m[2]) } });
      }
      return { status: 200, body: { ...meta, files: entries.map(e => ({ ...e, status: status[e.status] || e.status, ...counts.get(e.path), patch: true })), truncated, countsTruncated: stats.truncated } };
    }
    const rel = query.get('path');
    if (!rel || path.isAbsolute(rel) || /[\x00-\x1f]/.test(rel) || rel.split(/[\\/]/).some(p => p === '..' || p === '.git')) throw fail(400, 'invalid_path', 'Use a checkout-relative file path without traversal.');
    const changes = await changesSince(git.cwd, baseCommit, { head: git.commit });
    const entry = changes.entries.find(e => e.path === rel);
    if (kind === 'diff') {
      const paths = [entry?.oldPath, rel].filter(Boolean).map(p => `:(literal)${p}`);
      const r = await gitBytes(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--relative', '-M', baseCommit, git.commit, '--', ...paths], git.cwd, { limit: 2_000_000 });
      const text = r.bytes.toString('utf8'); const all = text ? text.split('\n') : [];
      const from = number(query, 'from', 1, Number.MAX_SAFE_INTEGER), limit = number(query, 'limit', 600, 1000);
      const lines = all.slice(from - 1, from - 1 + limit).map((text, i) => ({ n: from + i, text }));
      return { status: 200, body: { ...meta, path: rel, lines, total: all.length, hasMore: from - 1 + lines.length < all.length, truncatedPatch: r.truncated } };
    }
    const side = query.get('side') || 'after';
    if (!['after','before'].includes(side)) throw fail(400, 'invalid_side', 'side must be before or after');
    const b = await blobAt(git.cwd, side === 'before' ? baseCommit : git.commit, repo.prefix + (side === 'before' ? entry?.oldPath || rel : rel), { limit: 2_000_001 });
    if (!b) throw fail(404, 'missing_file', `No such file in the recorded Git commit: ${rel}`);
    if (b.truncated || b.bytes.length > 2_000_000) throw fail(413, 'too_large', 'File is larger than 2 MB');
    if (b.bytes.includes(0)) throw fail(415, 'binary_file', 'Binary file: no text excerpt');
    const all = b.bytes.toString('utf8').split(/\r?\n/);
    const from = number(query, 'from', 1, Number.MAX_SAFE_INTEGER), to = number(query, 'to', from, Number.MAX_SAFE_INTEGER);
    if (to < from) throw fail(400, 'invalid_range', 'to must be at least from');
    if (from > all.length) throw fail(416, 'range_outside_file', `Line ${from} is beyond this file (${all.length} lines)`);
    const lines = []; let chars = 0;
    for (let n = from; n <= Math.min(to, all.length) && lines.length < 240 && chars < 100_000; n++) { const text = all[n - 1].slice(0, 100_000 - chars); lines.push({ n, text }); chars += text.length; }
    return { status: 200, body: { ...meta, path: rel, side, lines, total: all.length, truncated: (lines.at(-1)?.n || 0) < Math.min(to, all.length) } };
  } catch (err) {
    return { status: err.status || 404, body: { code: err.code || 'source_unavailable', error: err.message } };
  }
}
