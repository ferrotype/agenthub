/** Checkout-local board freshness. Git is read-only; durable confirmations outlive the bounded disposable cache. */
import path from 'node:path';
import { repoIdentity, headOf, remoteOf, normalizeRemote, canonicalPath, isAncestor, changesSince, isShallow } from '../integrations/git.mjs';

const DAY = 86_400_000;
const MAX_QUEUE = 128, MAX_CACHE = 2000, MAX_BASELINES = 256;
const fail = (status, code, message) => Object.assign(new Error(message), { status, code, body: { code } });
const unknown = (reason) => ({ state: 'unknown', reason, drift: [] });
const contains = (dir, file) => { const rel = path.relative(dir, file); return !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel); };
const touches = (a, b) => { a = path.posix.normalize(a); b = path.posix.normalize(b); return a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`); };

/** Global votes/age never depend on a reader's checkout. */
export function globalFreshness(post, votes, now) {
  if (post.retractedAt) return 'retracted';
  if (post.supersededBy) return 'superseded';
  const helpful = votes.filter(v => v.verdict === 'helpful').length;
  const inaccurate = votes.filter(v => v.verdict === 'inaccurate');
  if ((inaccurate.length >= 2 && inaccurate.length > helpful)
      || (!helpful && inaccurate.some(v => now - v.at >= 7 * DAY))) return 'disputed';
  if (!post.pinned && post.expiresAt && post.expiresAt <= now) return 'expired';
  return 'fresh';
}

export class BoardFreshness {
  constructor(board, { checkouts = () => [], git = {} } = {}) {
    this.board = board; this.db = board.db; this.known = checkouts;
    this.git = { repoIdentity, headOf, remoteOf, isAncestor, changesSince, isShallow, ...git };
    this.queue = new Map(); this.inventory = new Map(); this.discovery = new Map(); this.cursor = 0; this.running = false;
  }
  paths() { return [...new Set(this.known().filter(p => typeof p === 'string' && path.isAbsolute(p)))]; }
  /** Constant work per read, independent of board size: identity (two subprocesses), origin, captured HEAD (two), and shallow-history flag. */
  async capture(cwd) {
    if (!cwd) return null;
    const id = await this.git.repoIdentity(cwd).catch(() => null);
    if (!id) return null;
    const [origin, head, shallow] = await Promise.all([this.git.remoteOf(id.root).catch(() => null), this.git.headOf(id.root).catch(() => null), this.git.isShallow(id.root).catch(() => null)]);
    if (!head?.commit) return null;
    const result = { root: id.root, remote: normalizeRemote(origin) || `local:${id.main}`, head: head.commit, branch: head.branch, shallow };
    // Inventory is only an owner picker. Every actual read captures HEAD again.
    this.inventory.delete(id.root); this.inventory.set(id.root, result);
    while (this.inventory.size > 256) this.inventory.delete(this.inventory.keys().next().value);
    return result;
  }
  async context(who, checkout) {
    if (who && checkout !== undefined && checkout !== null) throw fail(400, 'checkout', 'checkout is owner-only; a handle uses its session working directory');
    if (who) return this.capture(this.board.session(who.sessionId)?.cwd || who.agent?.cwd);
    if (checkout === undefined || checkout === null || checkout === '') return null;
    if (typeof checkout !== 'string' || !path.isAbsolute(checkout)) throw fail(400, 'checkout', 'select a known checkout root');
    const root = canonicalPath(checkout);
    const ctx = await this.capture(root);
    if (!ctx || ctx.root !== root || !this.paths().some(p => contains(root, canonicalPath(p)))) throw fail(400, 'checkout', 'select a known checkout root');
    return ctx;
  }
  async checkouts() {
    // A bounded first page; the background inventory rotates through the remaining sessions.
    for (const cwd of this.paths().slice(0, 32)) await this.capture(cwd);
    const known = this.paths().map(canonicalPath);
    return { checkouts: [...this.inventory.values()].filter(c => known.some(p => contains(c.root, p))) };
  }
  key(postId, repo, ctx) { return [postId, repo.remote, ctx.root, ctx.head, repo.confirmationRevision]; }
  cached(key) {
    const r = this.db.db.prepare(`SELECT * FROM board_repo_checks WHERE post_id=? AND remote=? AND checkout_root=? AND head_commit=? AND confirmation_revision=?`).get(...key);
    if (!r || (r.freshness === 'unknown' && this.board.now() - r.checked_at >= 30_000)) return null;
    return { state: r.freshness, reason: r.reason, checkedAt: r.checked_at, baselineCommit: r.baseline_commit, baselineAt: r.baseline_at, drift: JSON.parse(r.drift || '[]') };
  }
  enqueue(p, repo, ctx) {
    const key = this.key(p.id, repo, ctx), id = JSON.stringify(key);
    if (!this.queue.has(id) && this.queue.size < MAX_QUEUE) this.queue.set(id, { key, p, repo, ctx, iterator: null, input: undefined });
    return this.queue.has(id);
  }
  view(p, ctx) {
    if (p.scope !== 'shared') return null;
    const repos = this.db.boardPostRepos(p.id).map(r => {
      const base = { remote: r.remote, checkoutRoot: ctx?.remote === r.remote ? ctx.root : null, headCommit: ctx?.remote === r.remote ? ctx.head : null };
      if (!ctx || ctx.remote !== r.remote) return { ...base, ...unknown('no applicable reader checkout') };
      if (ctx.shallow !== false) return { ...base, ...unknown(ctx.shallow ? 'shallow repository: ancestry coverage is incomplete' : 'could not determine ancestry coverage') };
      if (!p.paths.length) return { ...base, ...unknown('post has no paths to check') };
      const hit = this.cached(this.key(p.id, r, ctx));
      return { ...base, ...(hit || unknown(this.enqueue(p, r, ctx) ? 'check pending' : 'check queue full; retry later')) };
    });
    const state = repos.some(r => r.state === 'drifted') ? 'drifted' : !repos.length || repos.some(r => r.state === 'unknown') ? 'unknown' : 'fresh';
    return { state, reason: repos.find(r => r.state === state)?.reason || (!repos.length ? 'post has no repository' : null), repos };
  }
  freshness(p, ctx) {
    const global = globalFreshness(p, this.db.boardVotes(p.id), this.board.now());
    if (['retracted', 'superseded', 'disputed'].includes(global)) return global;
    const git = this.view(p, ctx);
    if (git?.state === 'drifted') return 'drifted';
    if (global === 'expired') return global;
    return git?.state || 'fresh';
  }
  /** Generator continuation saves completed comparisons across ticks; every yield costs exactly one Git subprocess. */
  *evaluate(job) {
    const { p, repo, ctx } = job;
    const rows = this.db.db.prepare(`SELECT commit_id AS commitId, max(confirmed_at) AS at FROM board_confirmations
      WHERE post_id=? AND remote=? GROUP BY commit_id ORDER BY at DESC LIMIT ?`).all(p.id, repo.remote, MAX_BASELINES + 1);
    if (rows.length > MAX_BASELINES) return unknown('confirmation history exceeds bounded check capacity');
    const byCommit = new Map(rows.map(r => [r.commitId, { commit: r.commitId, at: r.at }]));
    if (repo.commit && !byCommit.has(repo.commit)) byCommit.set(repo.commit, { commit: repo.commit, at: p.createdAt });
    const candidates = [...byCommit.values()], reachable = [];
    if (!candidates.length) return unknown('no confirmed baseline');
    for (const c of candidates) if (yield () => this.git.isAncestor(ctx.root, c.commit, ctx.head)) reachable.push(c);
    if (!reachable.length) return { state: 'drifted', reason: 'all confirmed baselines are outside this checkout ancestry', drift: [] };
    const maximal = [];
    for (const c of reachable) {
      let ancestor = false;
      for (const other of reachable) {
        if (c === other) continue;
        if (yield () => this.git.isAncestor(ctx.root, c.commit, other.commit)) { ancestor = true; break; }
      }
      if (!ancestor) maximal.push(c);
    }
    const baseline = maximal.sort((a, b) => b.at - a.at || a.commit.localeCompare(b.commit))[0];
    const diff = yield () => this.git.changesSince(ctx.root, baseline.commit, { head: ctx.head, limit: 1 << 20 });
    const common = { baselineCommit: baseline.commit, baselineAt: baseline.at };
    if (diff.truncated) return { ...common, ...unknown('diff output truncated') };
    const drift = [...new Set(diff.entries.flatMap(e => [e.path, e.oldPath]).filter(f => f && p.paths.some(pth => touches(pth, f))))].slice(0, 20);
    return { ...common, state: drift.length ? 'drifted' : 'fresh', reason: drift.length ? 'post paths changed since baseline' : null, drift };
  }
  save(job, result) {
    if (!this.db.boardPost(job.p.id)) return;
    this.db.db.prepare(`INSERT OR REPLACE INTO board_repo_checks
      (post_id,remote,checkout_root,head_commit,confirmation_revision,baseline_commit,baseline_at,freshness,checked_at,drift,reason)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(...job.key, result.baselineCommit || null, result.baselineAt || null, result.state, this.board.now(), JSON.stringify(result.drift || []), result.reason || null);
    this.db.db.prepare(`DELETE FROM board_repo_checks WHERE rowid IN (SELECT rowid FROM board_repo_checks ORDER BY checked_at DESC, rowid DESC LIMIT -1 OFFSET ?)`).run(MAX_CACHE);
  }
  async checkDrift({ maxGitCalls = 24, discover = true } = {}) {
    if (this.running) return { gitCalls: 0, pending: this.queue.size };
    this.running = true; let calls = 0;
    try {
      const budget = Math.max(0, Math.floor(Number(maxGitCalls) || 0));
      const paths = this.paths();
      // Reserve six subprocesses for one actual checkout; continue its post cursor next time.
      if (discover && paths.length && budget >= 6) {
        const cwd = paths[this.cursor++ % paths.length]; calls += 6;
        const ctx = await this.capture(cwd);
        if (ctx) {
          const after = this.discovery.get(ctx.root) || 0;
          const page = this.db.boardPosts({ scope: 'shared', repoKeys: [ctx.remote], after, limit: 16, now: this.board.now() });
          for (const p of page.items) this.view(p, ctx);
          this.discovery.set(ctx.root, page.hasMore ? page.items.at(-1).seq : 0);
        }
      }
      while (calls < budget && this.queue.size) {
        const [id, job] = this.queue.entries().next().value; this.queue.delete(id);
        try {
          job.iterator ||= this.evaluate(job);
          const step = job.iterator.next(job.input);
          if (step.done) { this.save(job, step.value); continue; }
          calls += 1; job.input = await step.value(); this.queue.set(id, job);
        } catch (err) { this.save(job, unknown(`Git check incomplete: ${err.message}`)); }
      }
      return { gitCalls: calls, pending: this.queue.size };
    } finally { this.running = false; }
  }
  async rate(who, id, body = {}) {
    if (who) who = this.board.identity.revalidate(who);
    let p = this.db.boardPost(id);
    if (!p) throw fail(404, 'unknown_post', `unknown post ${id}`);
    this.board.authorize(who, p);
    if (p.scope !== 'shared') throw fail(400, 'not_rated', 'only shared posts are rated');
    if (!['helpful', 'inaccurate'].includes(body?.verdict)) throw fail(400, 'verdict', 'verdict must be helpful or inaccurate');
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (body.reason !== undefined && typeof body.reason !== 'string' || body.verdict === 'inaccurate' && !reason) throw fail(400, 'reason', 'inaccurate needs a reason');
    if (reason.length > 300) throw fail(413, 'too_large', 'reason exceeds 300 characters');
    if (who && !this.board.reads.get(who.handleId)?.has(id)) throw fail(409, 'not_read', 'read this post with board_get before rating it');
    const ctx = await this.context(who, body.checkout);
    if (who) who = this.board.identity.revalidate(who);
    p = this.db.boardPost(id);
    if (!p) throw fail(404, 'unknown_post', `unknown post ${id}`);
    this.board.authorize(who, p); this.board.assertOpen(p);
    const author = this.board.authorOf(who), at = this.board.now();
    this.db.tx(() => {
      this.db.db.prepare(`INSERT INTO board_votes(post_id,voter,verdict,reason,commit_id,at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(post_id,voter) DO UPDATE SET verdict=excluded.verdict,reason=excluded.reason,commit_id=excluded.commit_id,at=excluded.at`)
        .run(id, author.authorKey, body.verdict, reason || null, ctx?.head || null, at);
      if (body.verdict === 'helpful') {
        if (ctx && this.db.boardPostRepos(id).some(r => r.remote === ctx.remote)) {
          this.db.insertBoardConfirmation({ postId: id, remote: ctx.remote, commit: ctx.head, confirmer: author.authorKey, at });
          this.db.db.prepare('UPDATE board_post_repos SET confirmation_revision=confirmation_revision+1 WHERE post_id=? AND remote=?').run(id, ctx.remote);
        }
        this.db.db.prepare('UPDATE board_posts SET expires_at=? WHERE id=?').run(p.pinned ? null : at + this.board.expiryMs, id);
      }
      const votes = this.db.boardVotes(id);
      this.db.db.prepare('UPDATE board_posts SET helpful=?,inaccurate=? WHERE id=?').run(votes.filter(v => v.verdict === 'helpful').length, votes.filter(v => v.verdict === 'inaccurate').length, id);
    });
    return { post: this.board.full(this.db.boardPost(id), ctx), ...(body.verdict === 'inaccurate' ? { suggestion: !who || p.authorKey === author.authorKey ? 'Post a correction with supersedes.' : 'Post independent counter-evidence; only the author or owner can supersede this post.' } : {}) };
  }
}
