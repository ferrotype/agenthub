/**
 * Board freshness (docs/api.md: Boards). Two layers: global rules from votes and age (dispute, expiry), and a Git view
 * that is local to one reader's checkout, its captured HEAD and the post's confirmation revision. Git is read-only and
 * runs in a bounded budget per tick; a view's result is cached in the disposable `board_repo_checks` table and never
 * changes a post's global state. Confirmations (`board_confirmations`) are durable: authoring seeds them, helpful votes
 * extend them, and they are the candidate baselines a drift check diffs against.
 */
import path from 'node:path';
import { repoIdentity, headOf, remoteOf, normalizeRemote, canonicalPath, isAncestor, independentCommits, changesSince, isShallow } from '../integrations/git.mjs';
import { fail, pathsOverlap } from './board-common.mjs';

const DAY = 86_400_000;
const MAX_QUEUE = 128;        // views waiting for a check
const MAX_CACHE = 2000;       // cached view results
const MAX_BASELINES = 256;    // distinct confirmed commits one check will consider
const MAX_INVENTORY = 256;    // checkouts remembered for the owner's picker
const UNKNOWN_RETRY_MS = 30_000; // an unknown result is tried again after this long
const DISCOVERY_PAGE = 16;    // shared posts of one checkout queued per tick
const CAPTURE_CALLS = 6;      // Git subprocesses one capture() costs: identity, main root, origin, HEAD (two), shallow flag
const PICKER_CAPTURES = 8;    // directories the owner's checkout picker captures per request beyond what the inventory holds
const unknown = (reason) => ({ state: 'unknown', reason, drift: [] });
const fresh = (reason = null) => ({ state: 'fresh', reason, drift: [] });
const NO_PATHS = 'no paths to check: nothing in this post can drift';
const contains = (dir, file) => { const rel = path.relative(dir, file); return !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel); };
/** A view's cache key as an array (queue ids) and as the record the database names. */
const keyOf = (postId, repo, ctx) => [postId, repo.remote, ctx.root, ctx.head, repo.confirmationRevision];
const viewOf = ([postId, remote, checkoutRoot, headCommit, confirmationRevision]) => ({ postId, remote, checkoutRoot, headCommit, confirmationRevision });

/** Global freshness from votes and age: it never depends on a reader's checkout. */
export function globalFreshness(post, votes, now) {
  if (post.retractedAt) return 'retracted';
  if (post.supersededBy) return 'superseded';
  const helpful = votes.filter((v) => v.verdict === 'helpful');
  const inaccurate = votes.filter((v) => v.verdict === 'inaccurate');
  // Only a helpful vote at or after a complaint answers it; older endorsements do not.
  const unanswered = inaccurate.some((v) => now - v.at >= 7 * DAY && !helpful.some((h) => h.at >= v.at));
  if ((inaccurate.length >= 2 && inaccurate.length > helpful.length) || unanswered) return 'disputed';
  if (!post.pinned && post.expiresAt && post.expiresAt <= now) return 'expired';
  return 'fresh';
}

export class BoardFreshness {
  /** `checkouts()` lists the directories the hub knows (session cwds, configured roots); `git` is injectable for tests. */
  constructor(board, { checkouts = () => [], git = {} } = {}) {
    this.board = board; this.db = board.db; this.known = checkouts;
    this.git = { repoIdentity, headOf, remoteOf, isAncestor, independentCommits, changesSince, isShallow, ...git };
    this.queue = new Map();     // view id -> job waiting for Git budget
    this.inventory = new Map(); // checkout root -> last capture, for the owner's picker
    this.discovery = new Map(); // checkout root -> seq cursor of the shared posts already queued for it
    this.cursor = 0; this.running = false;
  }
  paths() { return [...new Set(this.known().filter((p) => typeof p === 'string' && path.isAbsolute(p)))]; }

  /** Constant work per read, independent of board size: the checkout's identity, origin, captured HEAD and shallow flag. */
  async capture(cwd) {
    if (!cwd) return null;
    const id = await this.git.repoIdentity(cwd).catch(() => null);
    if (!id) return null;
    const [origin, head, shallow] = await Promise.all([this.git.remoteOf(id.root).catch(() => null), this.git.headOf(id.root).catch(() => null), this.git.isShallow(id.root).catch(() => null)]);
    if (!head?.commit) return null;
    const result = { root: id.root, remote: normalizeRemote(origin) || `local:${id.main}`, head: head.commit, branch: head.branch, shallow };
    // The inventory only feeds the owner's picker; every actual read captures HEAD again.
    this.inventory.delete(id.root); this.inventory.set(id.root, result);
    while (this.inventory.size > MAX_INVENTORY) this.inventory.delete(this.inventory.keys().next().value);
    return result;
  }

  /** The reader's checkout: a handle's session working directory; for the owner, an explicit known root or none. */
  async context(who, checkout) {
    if (who && checkout !== undefined && checkout !== null) throw fail(400, 'checkout', 'checkout is owner-only; a handle uses its session working directory');
    if (who) return this.capture(this.board.session(who.sessionId)?.cwd || who.agent?.cwd);
    if (checkout === undefined || checkout === null || checkout === '') return null;
    if (typeof checkout !== 'string' || !path.isAbsolute(checkout)) throw fail(400, 'checkout', 'select a known checkout root');
    // Only a folder the hub already knows is inspected: the check comes before any Git runs there.
    const root = canonicalPath(checkout);
    if (!this.paths().some((p) => contains(root, canonicalPath(p)))) throw fail(400, 'checkout', 'select a known checkout root');
    const ctx = await this.capture(root);
    if (!ctx || ctx.root !== root) throw fail(400, 'checkout', 'select a known checkout root');
    return ctx;
  }

  /**
   * The owner's picker. Reads and the background pass keep the inventory current; a request captures only a few known
   * directories the inventory has not seen yet, so opening the picker costs a bounded amount of Git, not one pass per folder.
   */
  async checkouts() {
    const known = this.paths().map(canonicalPath);
    const seen = [...this.inventory.values()].map((c) => c.root);
    for (const cwd of known.filter((p) => !seen.some((root) => contains(root, p))).slice(0, PICKER_CAPTURES)) await this.capture(cwd);
    return { checkouts: [...this.inventory.values()].filter((c) => known.some((p) => contains(c.root, p))) };
  }

  cached(key) {
    const r = this.db.boardCheck(viewOf(key));
    if (!r || (r.state === 'unknown' && this.board.now() - r.checkedAt >= UNKNOWN_RETRY_MS)) return null;
    return r;
  }
  enqueue(p, repo, ctx) {
    const key = keyOf(p.id, repo, ctx), id = JSON.stringify(key);
    if (!this.queue.has(id) && this.queue.size < MAX_QUEUE) this.queue.set(id, { key, p, repo, ctx, iterator: null, input: undefined });
    return this.queue.has(id);
  }

  /**
   * The Git view of a shared post for one reader checkout: per repository, fresh, drifted or unknown with a reason.
   * A post without paths has nothing that can drift: it is fresh wherever it is read. Everything the check cannot
   * prove (no matching checkout, shallow history, a pending or failed check) stays unknown rather than clean.
   */
  view(p, ctx) {
    if (p.scope !== 'shared') return null;
    const pathless = !p.paths.length;
    const repos = this.db.boardPostRepos(p.id).map((r) => {
      const mine = ctx?.remote === r.remote;
      const base = { remote: r.remote, checkoutRoot: mine ? ctx.root : null, headCommit: mine ? ctx.head : null };
      if (pathless) return { ...base, ...fresh(NO_PATHS) };
      if (!mine) return { ...base, ...unknown('no applicable reader checkout') };
      if (ctx.shallow !== false) return { ...base, ...unknown(ctx.shallow ? 'shallow repository: ancestry coverage is incomplete' : 'could not determine ancestry coverage') };
      const hit = this.cached(keyOf(p.id, r, ctx));
      return { ...base, ...(hit || unknown(this.enqueue(p, r, ctx) ? 'check pending' : 'check queue full; retry later')) };
    });
    if (pathless) return { state: 'fresh', reason: NO_PATHS, repos };
    const state = repos.some((r) => r.state === 'drifted') ? 'drifted' : !repos.length || repos.some((r) => r.state === 'unknown') ? 'unknown' : 'fresh';
    return { state, reason: repos.find((r) => r.state === state)?.reason || (!repos.length ? 'post has no repository' : null), repos };
  }
  /** Global rules first (they end the question), then the reader's Git view. */
  freshness(p, ctx) {
    const global = globalFreshness(p, this.db.boardVotes(p.id), this.board.now());
    if (['retracted', 'superseded', 'disputed'].includes(global)) return global;
    const git = this.view(p, ctx);
    if (git?.state === 'drifted') return 'drifted';
    if (global === 'expired') return global;
    return git?.state || 'fresh';
  }

  /**
   * One view's check, as a generator so the budget is spent one Git subprocess per step across ticks. The candidate
   * baselines are the authoring commit and every confirmed commit; those reachable from the captured HEAD are kept,
   * `merge-base --independent` keeps the ones no other candidate reaches (one call, not one per pair), the latest
   * confirmation among those is the baseline, and the diff from it to HEAD is intersected with the post's paths.
   */
  *evaluate(job) {
    const { p, repo, ctx } = job;
    const rows = this.db.boardConfirmationCommits(p.id, repo.remote, MAX_BASELINES + 1);
    if (rows.length > MAX_BASELINES) return unknown('confirmation history exceeds bounded check capacity');
    const byCommit = new Map(rows.map((r) => [r.commit, r]));
    if (repo.commit && !byCommit.has(repo.commit)) byCommit.set(repo.commit, { commit: repo.commit, at: p.createdAt });
    const candidates = [...byCommit.values()], reachable = [];
    if (!candidates.length) return unknown('no confirmed baseline');
    for (const c of candidates) if (yield () => this.git.isAncestor(ctx.root, c.commit, ctx.head)) reachable.push(c);
    if (!reachable.length) return { state: 'drifted', reason: 'all confirmed baselines are outside this checkout ancestry', drift: [] };
    const tips = reachable.length > 1 ? yield () => this.git.independentCommits(ctx.root, reachable.map((c) => c.commit)) : reachable.map((c) => c.commit);
    const maximal = reachable.filter((c) => tips.includes(c.commit));
    if (!maximal.length) return unknown('no independent baseline among the reachable confirmations');
    const baseline = maximal.sort((a, b) => b.at - a.at || a.commit.localeCompare(b.commit))[0];
    const diff = yield () => this.git.changesSince(ctx.root, baseline.commit, { head: ctx.head, limit: 1 << 20 });
    const common = { baselineCommit: baseline.commit, baselineAt: baseline.at };
    if (diff.truncated) return { ...common, ...unknown('diff output truncated') };
    const drift = [...new Set(diff.entries.flatMap((e) => [e.path, e.oldPath]).filter((f) => f && p.paths.some((own) => pathsOverlap(own, f))))].slice(0, 20);
    return { ...common, state: drift.length ? 'drifted' : 'fresh', reason: drift.length ? 'post paths changed since baseline' : null, drift };
  }
  save(job, result) {
    if (!this.db.boardPost(job.p.id)) return;
    this.db.saveBoardCheck(viewOf(job.key), result, { at: this.board.now(), keep: MAX_CACHE });
  }

  /**
   * One tick on the repo refresh timer: with `discover`, capture one known checkout and queue a page of the shared posts
   * about its repository; then advance queued checks until the Git budget is spent. Returns what it did.
   */
  async checkDrift({ maxGitCalls = 24, discover = true } = {}) {
    if (this.running) return { gitCalls: 0, pending: this.queue.size };
    this.running = true; let calls = 0;
    try {
      const budget = Math.max(0, Math.floor(Number(maxGitCalls) || 0));
      const paths = this.paths();
      if (discover && paths.length && budget >= CAPTURE_CALLS) {
        const cwd = paths[this.cursor++ % paths.length]; calls += CAPTURE_CALLS;
        const ctx = await this.capture(cwd);
        if (ctx) {
          const after = this.discovery.get(ctx.root) || 0;
          const page = this.db.boardPosts({ scope: 'shared', repoKeys: [ctx.remote], after, limit: DISCOVERY_PAGE, now: this.board.now() });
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

  /**
   * A reader rates a shared post it fetched with this handle: one vote per author key, replaced on a repeat. A helpful
   * vote confirms the post at the rater's checkout HEAD (when the post names that repository) and renews its expiry;
   * an inaccurate one needs a reason. The handle is revalidated after the Git capture, before anything is written.
   */
  async rate(who, id, body = {}) {
    if (who) who = this.board.identity.revalidate(who);
    let p = this.db.boardPost(id);
    if (!p) throw fail(404, 'unknown_post', `unknown post ${id}`);
    this.board.authorize(who, p);
    if (p.scope !== 'shared') throw fail(400, 'not_rated', 'only shared posts are rated');
    if (!['helpful', 'inaccurate'].includes(body?.verdict)) throw fail(400, 'verdict', 'verdict must be helpful or inaccurate');
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if ((body.reason !== undefined && typeof body.reason !== 'string') || (body.verdict === 'inaccurate' && !reason)) throw fail(400, 'reason', 'inaccurate needs a reason');
    if (reason.length > 300) throw fail(413, 'too_large', 'reason exceeds 300 characters');
    if (who && !this.board.reads.get(who.handleId)?.has(id)) throw fail(409, 'not_read', 'read this post with board_get before rating it');
    const ctx = await this.context(who, body.checkout);
    if (who) who = this.board.identity.revalidate(who);
    p = this.db.boardPost(id);
    if (!p) throw fail(404, 'unknown_post', `unknown post ${id}`);
    this.board.authorize(who, p); this.board.assertOpen(p);
    const author = this.board.authorOf(who), at = this.board.now();
    this.db.tx(() => {
      this.db.upsertBoardVote({ postId: id, voter: author.authorKey, verdict: body.verdict, reason: reason || null, commit: ctx?.head || null, at });
      if (body.verdict === 'helpful') {
        if (ctx && this.db.boardPostRepos(id).some((r) => r.remote === ctx.remote)) {
          this.db.insertBoardConfirmation({ postId: id, remote: ctx.remote, commit: ctx.head, confirmer: author.authorKey, at });
          this.db.bumpBoardConfirmationRevision(id, ctx.remote);
        }
        this.db.setBoardExpiry(id, p.pinned ? null : at + this.board.expiryMs);
      }
      const votes = this.db.boardVotes(id);
      this.db.setBoardVoteCounts(id, votes.filter((v) => v.verdict === 'helpful').length, votes.filter((v) => v.verdict === 'inaccurate').length);
    });
    const suggestion = body.verdict === 'inaccurate' ? { suggestion: !who || p.authorKey === author.authorKey ? 'Post a correction with supersedes.' : 'Post independent counter-evidence; only the author or owner can supersede this post.' } : {};
    return { post: this.board.full(this.db.boardPost(id), ctx), ...suggestion };
  }
}
