import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Board } from '../../server/core/board.mjs';
import { Db } from '../../server/core/db.mjs';
import { globalFreshness } from '../../server/core/board-freshness.mjs';
import { makeRepo } from '../helpers.mjs';

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-board-rating-'));
  const repo = makeRepo(path.join(root, 'repo'));
  git(repo, 'remote', 'add', 'origin', 'https://example.test/team/repo.git');
  const db = new Db(path.join(root, 'hub', 'state.db'));
  let now = Date.now(), seq = 0, revoked = false;
  const sessions = new Map(), known = [repo];
  const agents = { live: a => a?.state !== 'ended', tasksOf: () => [], taskFor: () => null, agent: () => null };
  const identity = { revalidate(p) { if (revoked) throw Object.assign(new Error('revoked'), { code: 'handle_revoked' }); return p; } };
  const board = new Board({ db, identity, agents, now: () => now, session: id => sessions.get(id), checkouts: () => known });
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'board-rating', root, agenthubHome: path.join(root, 'hub'), processes: [], liveHubUsed: false, cleanup: 'Close fixture DB and remove this exact fixture root.' }));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, repo, db, board, known, sessions,
    user(id, cwd = repo) { const p = { handleId: `h-${id}`, agentId: `ag-${id}`, sessionId: `codex:${id}`, attemptId: `at-${id}`, agent: { id: `ag-${id}`, role: 'coordinator', runtime: 'codex', cwd, state: 'registered' } }; sessions.set(p.sessionId, { cwd }); return p; },
    post(who = null, extra = {}) { return board.post(who, { requestId: `p-${++seq}`, scope: 'shared', kind: 'learning', title: 'Readme rule', body: 'Evidence', paths: ['README.md'], repos: [repo], ...extra }); },
    advance(ms) { now += ms; }, revoke() { revoked = true; },
    commit(cwd, file = 'README.md', content = `${++seq}\n`) { fs.writeFileSync(path.join(cwd, file), content); git(cwd, 'add', '-A'); git(cwd, '-c', 'user.name=test', '-c', 'user.email=test@test', 'commit', '-qm', 'change'); return git(cwd, 'rev-parse', 'HEAD'); },
    async checked(id, who = null, checkout = repo) { await board.get(who, id, who ? {} : { checkout }); for (let i = 0; i < 100 && board.freshness.queue.size; i++) await board.checkDrift({ maxGitCalls: 12, discover: false }); return board.get(who, id, who ? {} : { checkout }); },
  };
}

test('read-gated ratings use author votes, preserve confirmations, validate reasons and expire by time', async t => {
  const f = fixture(t), a = f.user('a'), b = f.user('b'); const p = (await f.post()).post;
  await assert.rejects(f.board.rate(a, p.id, { verdict: 'helpful' }), { code: 'not_read' });
  await f.board.get(a, p.id);
  await assert.rejects(f.board.rate(a, p.id, { verdict: 'inaccurate' }), { code: 'reason' });
  await assert.rejects(f.board.rate(a, p.id, { verdict: 'inaccurate', reason: 'x'.repeat(301) }), { code: 'too_large' });
  await assert.rejects(f.board.get(a, p.id, { checkout: f.repo }), { code: 'checkout' });
  const expiry = p.expiresAt; f.advance(1000);
  let r = await f.board.rate(a, p.id, { verdict: 'helpful' }); assert.ok(r.post.expiresAt > expiry);
  assert.equal(r.post.repos[0].confirmationRevision, 1);
  assert.equal(f.db.boardConfirmations(p.id, p.repos[0].remote).length, 2);
  await f.board.rate(a, p.id, { verdict: 'inaccurate', reason: 'wrong' });
  await f.board.get(b, p.id); r = await f.board.rate(b, p.id, { verdict: 'inaccurate', reason: 'also wrong' });
  assert.equal(r.post.freshness, 'disputed'); assert.equal(r.post.helpful, 0); assert.equal(r.post.inaccurate, 2);
  assert.equal(f.db.boardVotes(p.id).length, 2);
  assert.equal((await f.board.list(null, { scope: 'shared' })).items.length, 0);
  assert.equal((await f.board.list(null, { scope: 'shared', includeFaded: true })).items.length, 1);
  assert.equal(f.db.boardConfirmations(p.id, p.repos[0].remote).length, 2, 'replacing a vote keeps confirmations');
  await f.board.rate(null, p.id, { verdict: 'helpful' });
  assert.equal(f.db.boardConfirmations(p.id, p.repos[0].remote).length, 2, 'owner without checkout cannot confirm Git');
  assert.equal(globalFreshness({ ...p, pinned: true }, [{ verdict: 'inaccurate', at: 1 }], 7 * 86_400_000 + 1), 'disputed');
  assert.equal(globalFreshness({ ...p, pinned: true }, [], p.expiresAt + 1), 'fresh');
});

test('aged complaints ignore earlier endorsements, accept later replies and retain the majority rule', async t => {
  const f = fixture(t), a = f.user('a'), b = f.user('b'), day = 86_400_000;
  const p = (await f.post(null, { repos: [], paths: [], pinned: true })).post;
  await f.board.rate(null, p.id, { verdict: 'helpful' });
  f.advance(1);
  await f.board.get(a, p.id);
  await f.board.rate(a, p.id, { verdict: 'inaccurate', reason: 'Unanswered complaint' });
  f.advance(7 * day - 1);
  assert.equal((await f.board.get(null, p.id)).freshness, 'fresh', 'seven days have not elapsed');
  f.advance(1);
  assert.equal((await f.board.get(null, p.id)).freshness, 'disputed', 'an earlier endorsement does not answer the complaint');
  assert.deepEqual((await f.board.list(null, { scope: 'shared' })).items, []);
  assert.equal((await f.board.list(null, { scope: 'shared', includeFaded: true })).items[0].freshness, 'disputed');
  f.advance(day);
  await f.board.rate(null, p.id, { verdict: 'helpful' });
  assert.equal((await f.board.list(null, { scope: 'shared' })).items[0].freshness, 'fresh', 'a late reply clears the age-based dispute');
  assert.equal(f.db.boardVotes(p.id).length, 2, 'revoting replaces the endorsement');
  f.advance(1);
  await f.board.rate(a, p.id, { verdict: 'inaccurate', reason: 'New complaint after the reply' });
  f.advance(7 * day);
  assert.equal((await f.board.get(null, p.id)).freshness, 'disputed');
  await f.board.rate(null, p.id, { verdict: 'helpful' });
  await f.board.get(b, p.id);
  await f.board.rate(b, p.id, { verdict: 'inaccurate', reason: 'Independent complaint' });
  f.advance(1);
  assert.equal((await f.board.rate(null, p.id, { verdict: 'helpful' })).post.freshness, 'disputed', 'a later minority endorsement cannot defeat two inaccurate votes');
  const complaint = { verdict: 'inaccurate', at: 100 };
  for (const at of [100, 101]) assert.equal(globalFreshness(p, [complaint, { verdict: 'helpful', at }], 100 + 7 * day), 'fresh', 'an equal-time or later endorsement answers the complaint');
});

test('correction history includes retracted and expired predecessors without including unrelated faded posts', async t => {
  const f = fixture(t), extras = { repos: [], paths: [] };
  const original = (await f.post(null, extras)).post;
  const middle = (await f.post(null, { ...extras, supersedes: original.id })).post;
  f.advance(31 * 86_400_000);
  const current = (await f.post(null, { ...extras, supersedes: middle.id })).post;
  f.board.retract(null, original.id, { reason: 'Withdrawn guidance' });
  const unrelated = (await f.post(null, extras)).post;
  f.board.retract(null, unrelated.id, { reason: 'Unrelated withdrawal' });
  assert.deepEqual((await f.board.list(null, { scope: 'shared' })).items.map(p => p.id), [current.id]);
  const history = { scope: 'shared', includeSuperseded: true };
  assert.deepEqual((await f.board.list(null, history)).items.map(p => [p.id, p.freshness]), [[current.id, 'fresh'], [middle.id, 'superseded'], [original.id, 'retracted']]);
  assert.deepEqual((await f.board.list(null, { ...history, freshness: 'superseded' })).items.map(p => p.id), [middle.id]);
  assert.deepEqual((await f.board.list(null, { ...history, freshness: 'retracted' })).items.map(p => p.id), [original.id]);
  assert.deepEqual((await f.board.list(null, { ...history, limit: 1, before: middle.seq })).items.map(p => p.id), [original.id], 'history survives cursor filtering');
});

test('worktree drift is contextual, ignores dirty files, and confirmations on older branches cannot regress a newer baseline', async t => {
  const f = fixture(t), p = (await f.post()).post;
  const feature = path.join(f.root, 'feature'); git(f.repo, 'worktree', 'add', '-qb', 'feature', feature); f.known.push(feature);
  f.commit(f.repo); const newHead = git(f.repo, 'rev-parse', 'HEAD');
  assert.equal((await f.checked(p.id, null, feature)).freshness, 'fresh');
  assert.equal((await f.checked(p.id)).freshness, 'drifted');
  assert.equal(f.db.boardPost(p.id).fadedAt, null);
  assert.equal((await f.board.list(null, { checkout: f.repo })).items.length, 0);
  assert.equal((await f.board.list(null, { checkout: feature })).items.length, 1);
  await f.board.rate(null, p.id, { verdict: 'helpful', checkout: f.repo });
  assert.equal((await f.checked(p.id)).freshness, 'fresh');
  f.advance(1000); await f.board.rate(null, p.id, { verdict: 'helpful', checkout: feature });
  const current = await f.checked(p.id); assert.equal(current.git.repos[0].baselineCommit, newHead);
  fs.writeFileSync(path.join(f.repo, 'README.md'), 'dirty\n');
  assert.equal((await f.checked(p.id)).freshness, 'fresh', 'only commits affect freshness');
});

test('same-origin clone default listing uses remote identity without borrowing another checkout', async t => {
  const f = fixture(t), p = (await f.post()).post;
  const clone = path.join(f.root, 'clone'); git(f.root, 'clone', '-q', f.repo, clone); git(clone, 'remote', 'set-url', 'origin', 'ssh://git@example.test/team/repo.git');
  const who = f.user('clone', clone); f.known.push(clone);
  assert.deepEqual((await f.board.list(who)).items.map(p => p.id), [p.id]);
  const nested = path.join(clone, 'nested'); fs.mkdirSync(nested);
  const alias = path.join(f.root, 'clone-alias'); fs.symlinkSync(clone, alias);
  for (const repo of [clone, nested, alias, 'git@example.test:team/repo.git']) {
    assert.deepEqual((await f.board.list(who, { repo })).items.map(p => p.id), [p.id], repo);
    assert.deepEqual((await f.board.list(null, { scope: 'shared', repo })).items.map(p => p.id), [p.id], `owner: ${repo}`);
  }
  assert.equal((await f.checked(p.id, who)).freshness, 'fresh');
  assert.equal((await f.board.get(null, p.id)).freshness, 'unknown', 'owner must select its checkout');
  f.commit(clone); assert.equal((await f.checked(p.id, who)).freshness, 'drifted');
  assert.equal((await f.checked(p.id)).freshness, 'fresh');
});

test('captured HEAD and confirmation revision isolate delayed cache results', async t => {
  const f = fixture(t), p = (await f.post()).post;
  await f.board.get(null, p.id, { checkout: f.repo });
  const old = git(f.repo, 'rev-parse', 'HEAD'), newHead = f.commit(f.repo);
  await f.board.checkDrift({ maxGitCalls: 24, discover: false });
  const current = await f.board.get(null, p.id, { checkout: f.repo });
  assert.equal(current.freshness, 'unknown');
  assert.equal(current.git.repos[0].headCommit, newHead);
  assert.ok(f.db.db.prepare('SELECT 1 FROM board_repo_checks WHERE head_commit=?').get(old));
  assert.equal((await f.checked(p.id)).freshness, 'drifted');
  await f.board.rate(null, p.id, { verdict: 'helpful', checkout: f.repo });
  assert.equal((await f.board.get(null, p.id, { checkout: f.repo })).freshness, 'unknown');
  assert.equal((await f.checked(p.id)).freshness, 'fresh');
});

test('missing objects, truncated diffs and bounded jobs remain unknown; zero budget runs no checks', async t => {
  const f = fixture(t), p = (await f.post()).post;
  await f.board.get(null, p.id, { checkout: f.repo });
  assert.equal((await f.board.checkDrift({ maxGitCalls: 0, discover: false })).gitCalls, 0);
  assert.equal((await f.board.list(null, { checkout: f.repo })).items[0].freshness, 'unknown');
  const original = f.board.freshness.git.changesSince;
  f.board.freshness.git.changesSince = async () => ({ entries: [], truncated: true });
  assert.equal((await f.checked(p.id)).freshness, 'unknown');
  f.board.freshness.git.changesSince = original;
  f.advance(31_000);
  f.db.insertBoardConfirmation({ postId: p.id, remote: p.repos[0].remote, commit: 'a'.repeat(40), confirmer: 'test', at: 1 });
  const unknown = await f.checked(p.id); assert.equal(unknown.freshness, 'unknown'); assert.match(unknown.git.reason, /incomplete/i);
  assert.equal(f.db.boardPost(p.id).fadedAt, null);
});

test('reachable baseline can survive a reset, otherwise the known unreachable view is drifted', async t => {
  const f = fixture(t), first = git(f.repo, 'rev-parse', 'HEAD');
  f.commit(f.repo); const p = (await f.post()).post;
  git(f.repo, 'reset', '--hard', first);
  assert.equal((await f.checked(p.id)).freshness, 'drifted');
  await f.board.rate(null, p.id, { verdict: 'helpful', checkout: f.repo });
  assert.equal((await f.checked(p.id)).freshness, 'fresh');
});

test('filtered cursor pages advance past faded rows in both directions, and exact deletion preserves linked history', async t => {
  const f = fixture(t), a = f.user('a'), b = f.user('b');
  const posts = [];
  for (let i = 0; i < 55; i++) {
    const p = (await f.post(null, { repos: [], paths: [] })).post; posts.push(p);
    if (i % 3 !== 0) { for (const who of [a, b]) { await f.board.get(who, p.id); await f.board.rate(who, p.id, { verdict: 'inaccurate', reason: 'bad' }); } }
  }
  const page = await f.board.list(null, { limit: 4 }); assert.equal(page.items.length, 4); assert.equal(page.hasMore, true);
  const more = await f.board.list(null, { before: page.next, limit: 50 });
  assert.deepEqual([...page.items, ...more.items].map(p => p.id), posts.filter((_, i) => i % 3 === 0).reverse().map(p => p.id));
  const asc = await f.board.list(null, { after: 0, limit: 50 }); assert.equal(asc.items[0].id, posts[0].id);
  const p = (await f.post()).post; await f.checked(p.id); await f.board.rate(null, p.id, { verdict: 'helpful', checkout: f.repo }); await f.checked(p.id);
  const preview = (await f.board.get(null, p.id)).removalPreview;
  assert.deepEqual(f.board.remove(p.id), { removed: preview }); assert.equal(preview.post, 1); assert.equal(preview.votes, 1); assert.ok(preview.checks > 0);
  const old = posts[0]; const successor = (await f.post(null, { supersedes: old.id })).post;
  assert.throws(() => f.board.remove(old.id), { code: 'post_linked' }); assert.throws(() => f.board.remove(successor.id), { code: 'post_linked' });
});

test('rating revalidates after asynchronous Git and multi-repo views retain unknown coverage', async t => {
  const f = fixture(t), who = f.user('one'); const p = (await f.post(null, { repos: [f.repo, 'example.test/another/repo'] })).post;
  await f.board.get(who, p.id);
  const old = f.board.freshness.context.bind(f.board.freshness);
  f.board.freshness.context = async (...args) => { const ctx = await old(...args); f.revoke(); return ctx; };
  await assert.rejects(f.board.rate(who, p.id, { verdict: 'helpful' }), { code: 'handle_revoked' }); assert.equal(f.db.boardVotes(p.id).length, 0);
  f.board.freshness.context = old;
  const checked = await f.checked(p.id); assert.equal(checked.freshness, 'unknown'); assert.equal(checked.git.repos[0].state, 'fresh'); assert.equal(checked.git.repos[1].state, 'unknown');
  f.commit(f.repo); assert.equal((await f.checked(p.id)).freshness, 'drifted');
});

test('shallow checkouts keep ancestry coverage unknown instead of fading known but unreachable baselines', async t => {
  const f = fixture(t), p = (await f.post()).post; f.commit(f.repo);
  const shallow = path.join(f.root, 'shallow'); git(f.root, 'clone', '-q', '--depth', '1', `file://${f.repo}`, shallow);
  git(shallow, 'remote', 'set-url', 'origin', 'https://example.test/team/repo.git'); f.known.push(shallow);
  // Import the author object without completing the shallow intervening history.
  git(shallow, 'fetch', '-q', '--depth', '1', `file://${f.repo}`, p.repos[0].commit);
  const view = await f.checked(p.id, null, shallow);
  assert.equal(view.freshness, 'unknown'); assert.match(view.git.reason, /shallow/);
  assert.equal((await f.board.list(null, { checkout: shallow })).items.length, 1);
});

test('dot segments and repository-root paths cannot hide committed changes, including persisted slice-one paths', async t => {
  const f = fixture(t);
  const dotted = (await f.post(null, { paths: ['./README.md'] })).post;
  assert.deepEqual(dotted.paths, ['README.md']);
  const root = (await f.post(null, { paths: ['.'] })).post;
  f.db.db.prepare('UPDATE board_posts SET paths=? WHERE id=?').run(JSON.stringify(['./README.md']), dotted.id);
  f.commit(f.repo);
  assert.equal((await f.checked(dotted.id)).freshness, 'drifted'); assert.equal((await f.checked(root.id)).freshness, 'drifted');
  const page = await f.board.list(null, { path: './README.md', checkout: f.repo, includeFaded: true });
  assert.deepEqual(new Set(page.items.map(p => p.id)), new Set([dotted.id, root.id]));
});

test('checkout-path filters retain local repository identity without an origin', async t => {
  const f = fixture(t); git(f.repo, 'remote', 'remove', 'origin');
  const p = (await f.post()).post;
  const feature = path.join(f.root, 'feature'); git(f.repo, 'worktree', 'add', '-qb', 'feature', feature);
  const other = makeRepo(path.join(f.root, 'other'));
  for (const repo of [f.repo, feature]) assert.deepEqual((await f.board.list(null, { repo })).items.map(p => p.id), [p.id]);
  assert.deepEqual((await f.board.list(null, { repo: other })).items, []);
  fs.renameSync(f.repo, path.join(f.root, 'moved'));
  assert.deepEqual((await f.board.list(null, { repo: f.repo })).items.map(p => p.id), [p.id], 'unavailable old paths still match stored provenance');
});

test('a handle revoked during checkout-path filter resolution cannot read the board', async t => {
  const f = fixture(t), who = f.user('reader'); await f.post();
  const original = f.board.git.repoIdentity;
  f.board.git.repoIdentity = async cwd => { const id = await original(cwd); f.revoke(); return id; };
  await assert.rejects(f.board.list(who, { repo: f.repo }), { code: 'handle_revoked' });
});
