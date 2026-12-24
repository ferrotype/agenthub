// The folder and the code a request names (docs/api.md: Session collaboration), checked on real Git checkouts before
// anything is stored. The module is called as the hub calls it; one hub shows that a refusal stores and sends nothing.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { startHub, makeRepo } from '../helpers.mjs';
import { checkCode, checkoutRoot, reviewsByCommit, samePlace } from '../../server/core/checkout.mjs';

let root, repo, ui, wt, plain, other, main, tip;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
const commit = (cwd, file) => { fs.writeFileSync(path.join(cwd, file), `${file}\n`); git(cwd, 'add', '-A'); git(cwd, 'commit', '-qm', file); return git(cwd, 'rev-parse', 'HEAD'); };

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-checkout-')));
  repo = makeRepo(path.join(root, 'shop')); ui = path.join(repo, 'ui'); fs.mkdirSync(ui); main = commit(ui, 'a.js');
  wt = path.join(repo, '.trees', 'feature'); git(repo, 'worktree', 'add', '-q', '-b', 'feature', wt); tip = commit(wt, 'b.js'); // inside the main checkout, as many tools place them
  git(repo, 'tag', 'v1'); git(repo, 'branch', 'team/api'); git(repo, 'remote', 'add', 'origin', 'git@example.test:acme/shop-web.git');
  other = makeRepo(path.join(root, 'other')); plain = path.join(root, 'notes'); fs.mkdirSync(path.join(plain, 'sub'), { recursive: true });
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('two folders are one place when they are the same folder, or in the same checkout', () => {
  const link = path.join(root, 'link'); fs.symlinkSync(repo, link);
  for (const [a, b] of [[repo, repo], [repo, `${repo}/`], [repo, link], [repo, `${ui}/..`], [repo, ui], [ui, repo], [plain, path.join(plain, 'sub')]]) assert.equal(samePlace(a, b), true, `${a} and ${b}`);
  const upper = path.join(root, 'SHOP'); // the same folder only where the disk ignores letter case
  assert.equal(samePlace(repo, upper), fs.existsSync(upper) && fs.statSync(upper).ino === fs.statSync(repo).ino);
  for (const [a, b] of [[repo, wt], [wt, repo], [repo, other], [repo, plain], [path.join(plain, 'sub'), plain], [repo, path.join(repo, 'gone')], [path.join(repo, 'gone'), repo], [plain, `${plain}-2`]]) assert.equal(samePlace(a, b), false, `${a} and ${b}`);
  assert.deepEqual([checkoutRoot(ui), checkoutRoot(wt), checkoutRoot(plain)], [repo, wt, null]);
});

test('only a pure review of a commit goes by the commit alone', () => {
  const code = { commit: main };
  for (const role of ['review', 'Reviewer', ' review ', 'code review', 'security-reviewer', 'review/second review', 'implementation review', 'fix review', 'development reviewer', 'design and code review']) assert.equal(reviewsByCommit({ role, code }), true, role);
  for (const role of ['implement', 'preview', 'implement and review', 'fix + review', 'fix/review', 'fix the bug, then review', 'Refactor & review', 'review and test', 'reviewing']) assert.equal(reviewsByCommit({ role, code }), false, role);
  assert.equal(reviewsByCommit({ role: 'review', code: null }), false);
});

test('repository, branch, base and commit are checked where they come from; the target only has to read the commit', async () => {
  const code = { repo, branch: 'feature', base: 'main', commit: tip };
  const at = { caller: wt, target: repo };
  const ok = async (c, folders = at) => { const r = await checkCode({ ...code, ...c }, folders); assert.equal(r.ok, true, JSON.stringify(r)); return r.code; };
  const no = async (c, folders = at) => { const r = await checkCode({ ...code, ...c }, folders); assert.equal(r.ok, false, JSON.stringify(c)); assert.match(r.reason, /Nothing was sent\.$/); return [r.code, r.field ?? null, r.folder]; };

  assert.deepEqual(await ok({}), code);
  assert.equal((await ok({ commit: tip.slice(0, 7) })).commit, tip, 'the whole hash is kept');
  assert.equal((await ok({ commit: tip.toUpperCase() })).commit, tip);
  for (const name of [wt, ui, 'shop', 'shop-web', 'acme/shop-web', 'https://example.test/acme/shop-web.git']) await ok({ repo: name });
  for (const base of ['v1', main, 'team/api', 'refs/heads/main']) await ok({ base });

  // A name that can move is no commit, and neither is a branch that is called like one.
  git(repo, 'branch', 'abcdef1', tip);
  for (const commit of ['HEAD', 'feature', 'v1']) assert.deepEqual(await no({ commit }), ['code_mismatch', 'commit', null], commit);
  assert.deepEqual(await no({ commit: 'abcdef1' }), ['commit_inaccessible', null, repo]);
  assert.deepEqual(await no({ commit: 'a'.repeat(40) }), ['commit_inaccessible', null, repo]);

  assert.deepEqual(await no({ repo: '/nowhere/else' }), ['code_mismatch', 'repo', '/nowhere/else']);
  assert.deepEqual(await no({ repo: 'acme/other' }), ['code_mismatch', 'repo', wt]);
  assert.deepEqual(await no({ repo: other }), ['code_mismatch', 'commit', other], 'a repository that does not have the commit');
  for (const branch of ['gone', 'team', 'v1', 'feat*', '-x']) assert.deepEqual(await no({ branch }), ['code_mismatch', 'branch', repo], branch);
  assert.deepEqual(await no({ branch: 'main' }), ['code_mismatch', 'commit', repo], 'the commit is not on that branch');
  assert.deepEqual(await no({ base: 'gone' }), ['code_mismatch', 'base', repo]);

  // Caller and target in two clones: the branch is the caller's, and the target needs the commit only.
  const clone = path.join(root, 'clone'); git(root, 'clone', '-q', '--no-local', '--branch', 'main', '--single-branch', repo, clone);
  assert.deepEqual(await no({}, { caller: wt, target: clone }), ['commit_inaccessible', null, clone]);
  git(clone, 'fetch', '-q', 'origin', tip);
  await ok({}, { caller: wt, target: clone });
  assert.deepEqual(await no({ repo: clone }, { caller: wt, target: clone }), ['code_mismatch', 'branch', clone]);
  // A local branch that is behind the fetched one of the same name does not count against the commit.
  git(clone, 'branch', '--no-track', 'feature', main); git(clone, 'fetch', '-q', 'origin', 'feature:refs/remotes/origin/feature');
  await ok({ repo: clone }, { caller: clone, target: clone });
  await ok({ repo: clone, branch: 'origin/feature' }, { caller: clone, target: clone });

  // The folder a request names has the commit too, or it is about something else.
  await ok({}, { ...at, folder: wt });
  assert.deepEqual(await no({}, { ...at, folder: other }), ['code_mismatch', 'commit', other]);
  // A caller outside Git, or in another repository, names the target's repository by its address.
  for (const caller of [plain, other, null]) await ok({ repo: 'acme/shop-web' }, { caller, target: repo });
  assert.deepEqual(await no({ repo: 'shop' }, { caller: null, target: null }), ['commit_inaccessible', null, null]);
});

test('a refused request stores and sends nothing; a review across worktrees goes through, an implementation does not', async () => {
  const home = path.join(root, 'hub-home'); fs.mkdirSync(path.join(home, 'hub', 'mcp'), { recursive: true });
  const credential = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(path.join(home, 'hub', 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 });
  const H = await startHub({ home });
  try {
    const open = async (id, cwd) => /"(agenthub-proof:[A-Za-z0-9_.-]+)"/.exec((await H.hook('claude', id, 'SessionStart', { source: 'startup', cwd })).body.hookSpecificOutput.additionalContext)[1];
    const proof = await open('co-caller', wt); await open('co-target', repo);
    const ask = async (more) => { const r = await fetch(`${H.base}/api/collab/assignments`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}`, 'x-agenthub-proof': proof }, body: JSON.stringify({ target: { id: 'claude:co-target' }, role: 'review', task: 'Look at it', requestId: crypto.randomUUID(), new: true, ...more }) }); return { status: r.status, body: await r.json() }; };
    const items = async () => (await H.api('/api/collab/assignments')).body.items;
    const code = { repo, branch: 'feature', base: 'main', commit: tip.slice(0, 10) };

    for (const [more, expected] of [
      [{ role: 'implement', cwd: wt }, ['folder_mismatch', undefined]],
      [{ role: 'implement', cwd: wt, code }, ['folder_mismatch', undefined]],
      [{ role: 'implement and review', cwd: wt, code }, ['folder_mismatch', undefined]],
      [{ cwd: wt }, ['folder_mismatch', undefined]], // a review of nothing in particular works in its folder
      [{ cwd: other, code }, ['code_mismatch', 'commit']],
      [{ code: { ...code, branch: 'main' } }, ['code_mismatch', 'commit']],
      [{ code: { ...code, base: 'gone' } }, ['code_mismatch', 'base']],
    ]) { const r = await ask(more); assert.deepEqual([r.status, r.body.code, r.body.field], [409, ...expected], JSON.stringify(more)); }
    assert.deepEqual([(await items()).length, (await H.api('/api/sessions/claude:co-target')).body.outbox.length], [0, 0]);

    const review = await ask({ cwd: wt, code });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    assert.equal((await items())[0].code.commit, tip, 'both sides look at one commit, whatever is committed later');
    // Its shell went into a folder of the checkout: still the same place, both ways.
    await H.hook('claude', 'co-target', 'PostToolUse', { tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'cd ui' }, cwd: ui });
    assert.equal((await ask({ role: 'implement', cwd: repo })).status, 200);
    assert.deepEqual((await items()).map((a) => [a.role, a.folder.differs]).sort(), [['implement', false], ['review', true]]);
  } finally { await H.stop(); }
});
