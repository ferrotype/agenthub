/** Bounded read-only Git context for the commit handed to a review execution. */
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { gitBytes, repoIdentity, changesSince, blobAt, resolveCommit } from '../../integrations/git.mjs';

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const number = (query, key, fallback, max, min = 1) => {
  const text = query.get(key); if (text == null) return fallback;
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < min || n > max) throw fail(400, 'invalid_range', `Invalid ${key}`);
  return n;
};
const textLines = text => { const lines = text ? text.split(/\r?\n/) : []; if (text.endsWith('\n')) lines.pop(); return lines; };
const unavailable = () => fail(404, 'source_unavailable', 'Historical source unavailable: the checkout or recorded Git commits are no longer available.');

// Immutable commit pairs share merge-base and rename detection across files, source and patch requests.
// Bound both lifetime and count; rejected reads are never cached.
const cache = new Map();
function cached(key, read) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.promise;
  cache.delete(key);
  while (cache.size >= 32) cache.delete(cache.keys().next().value);
  const entry = { at: Date.now(), promise: Promise.resolve().then(read) }; cache.set(key, entry);
  entry.promise.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
  return entry.promise;
}

export async function gitReviewContext(hub, run, kind, query) {
  try {
    const executionId = query.get('execution');
    const x = executionId ? hub.flows.execution(run.id, executionId) : null;
    const git = x ? x.effects?.git || x.effects?.legacyGit : run.git;
    if (!git?.commit || !git.baseCommit) throw fail(404, 'source_unavailable', 'Historical source unavailable: this review has no recorded Git handoff. Its text and findings remain available.');
    const repo = await repoIdentity(git.cwd);
    if (!repo) throw unavailable();
    const cwd = repo.root;
    const key = JSON.stringify([cwd, git.baseCommit, git.commit]);
    const context = await cached(key, async () => {
      if (!await resolveCommit(cwd, git.commit, { strict: true }) || !await resolveCommit(cwd, git.baseCommit, { strict: true })) throw unavailable();
      const merge = await gitBytes(['merge-base', git.baseCommit, git.commit], cwd, { timeoutMs: 10_000, okCodes: [0, 1] });
      const baseCommit = merge.bytes.toString('utf8').trim();
      if (!/^[a-f\d]{40,64}$/.test(baseCommit)) throw fail(404, 'source_unavailable', 'The Git branches have no available common ancestor.');
      return { baseCommit, changes: null, counts: null };
    });
    const { baseCommit } = context;
    const changes = () => context.changes ||= changesSince(cwd, baseCommit, { head: git.commit }).catch(err => { context.changes = null; throw err; });
    const meta = { ...git, cwd, executionId, diffBase: baseCommit };
    const status = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange', U: 'unmerged' };
    if (kind === 'files') {
      const [{ entries, truncated }, stats] = await Promise.all([
        changes(),
        context.counts ||= gitBytes(['diff', '--numstat', '-z', '-M', '--relative', '--no-ext-diff', '--no-textconv', baseCommit, git.commit, '--', '.'], cwd, { limit: 4 << 20 }).catch(err => { context.counts = null; throw err; }),
      ]);
      const rows = stats.bytes.toString('utf8').split('\0'); rows.pop();
      const counts = new Map();
      for (let i = 0; i < rows.length; i++) {
        const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(rows[i]); if (!m) continue;
        let file = m[3]; if (!file) { i++; file = rows[++i]; }
        if (file === undefined) break;
        const binary = m[1] === '-' || m[2] === '-';
        counts.set(file, { binary, lines: binary ? null : { added: Number(m[1]), removed: Number(m[2]) } });
      }
      return { status: 200, body: { ...meta, files: entries.map(e => ({ ...e, status: status[e.status] || e.status, ...counts.get(e.path), patch: true })), truncated, countsTruncated: stats.truncated } };
    }
    const rel = query.get('path');
    if (!rel || path.isAbsolute(rel) || /[\x00-\x1f]/.test(rel) || rel.split(/[\\/]/).some(p => p === '..' || p === '.git')) throw fail(400, 'invalid_path', 'Use a checkout-relative file path without traversal.');
    const entry = (await changes()).entries.find(e => e.path === rel);
    if (kind === 'diff') {
      const paths = [entry?.oldPath, rel].filter(Boolean).map(p => `:(literal)${p}`);
      const r = await gitBytes(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--relative', '-M', baseCommit, git.commit, '--', ...paths], cwd, { limit: 2_000_000 });
      const decoder = new StringDecoder('utf8');
      const text = decoder.write(r.bytes) + (r.truncated ? '' : decoder.end());
      const all = textLines(text);
      const from = number(query, 'from', 1, Number.MAX_SAFE_INTEGER), limit = number(query, 'limit', 600, 1000);
      if (from > Math.max(1, all.length)) throw fail(416, 'range_outside_file', `Line ${from} is beyond this patch (${all.length} lines)`);
      const lines = all.slice(from - 1, from - 1 + limit).map((text, i) => ({ n: from + i, text }));
      return { status: 200, body: { ...meta, path: rel, oldPath: entry?.oldPath || null, status: status[entry?.status] || null, from, lines, total: all.length, hasMore: from - 1 + lines.length < all.length, truncatedPatch: r.truncated } };
    }
    const side = query.get('side') || 'after';
    if (!['after','before'].includes(side)) throw fail(400, 'invalid_side', 'side must be before or after');
    const b = await blobAt(cwd, side === 'before' ? baseCommit : git.commit, side === 'before' ? entry?.oldPath || rel : rel, { limit: 2_000_001 });
    if (!b) {
      if (!await resolveCommit(cwd, side === 'before' ? baseCommit : git.commit, { strict: true })) throw unavailable();
      throw fail(404, 'missing_file', `No such file in the recorded Git commit: ${rel}`);
    }
    if (b.truncated || b.bytes.length > 2_000_000) throw fail(413, 'too_large', 'File is larger than 2 MB');
    if (b.bytes.includes(0)) throw fail(415, 'binary_file', 'Binary file: no text excerpt');
    const all = textLines(b.bytes.toString('utf8'));
    const from = number(query, 'from', 1, Number.MAX_SAFE_INTEGER), to = number(query, 'to', from, Number.MAX_SAFE_INTEGER);
    const around = number(query, 'context', 8, 60, 0);
    if (to < from) throw fail(400, 'invalid_range', 'to must be at least from');
    if (from > Math.max(1, all.length)) throw fail(416, 'range_outside_file', `Line ${from} is beyond this file (${all.length} lines)`);
    const start = Math.max(1, from - around), requestedEnd = Math.min(to + around, all.length);
    const lines = []; let bytes = 0, truncatedBytes = false;
    for (let n = start; n <= requestedEnd && lines.length < 240; n++) {
      const full = Buffer.from(all[n - 1]);
      const remaining = 100_000 - bytes;
      if (remaining <= 0) { truncatedBytes = true; break; }
      const clipped = full.length > remaining;
      const text = clipped ? new StringDecoder('utf8').write(full.subarray(0, remaining)) : all[n - 1];
      lines.push({ n, text, hit: n >= from && n <= to }); bytes += Buffer.byteLength(text);
      if (clipped) { truncatedBytes = true; break; }
    }
    const end = lines.at(-1)?.n || 0;
    const truncatedLines = end < requestedEnd;
    return { status: 200, body: { ...meta, path: rel, side, from, to, start, end, lines, total: all.length, hasMore: end < all.length, truncatedBytes, truncatedLines, truncated: truncatedBytes || truncatedLines || to > all.length } };
  } catch (err) {
    const missingSource = ['ENOENT', 'ENOTDIR'].includes(err.code) || (err.code === 'git_failed' && /bad object|invalid object|not a valid object|not a git repository/i.test(err.message));
    const status = err.status || (err.code === 'git_timeout' ? 504 : missingSource ? 404 : 500);
    return { status, body: { code: missingSource ? 'source_unavailable' : err.code || 'context_error', error: err.message } };
  }
}
