import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATION_SQL, SCHEMA_VERSION } from '../../server/core/db.mjs';
import { startHub, makeRepo, sleep } from '../helpers.mjs';
import { planGitHandoff, validateGitHandoff, parseGitHandoff, existingGitHandoff, gitInstructions } from '../../server/flows/git-handoff.mjs';
import { cleanupSourceSnapshots } from '../../cli/cleanup-source-snapshots.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
const commit = (cwd, message) => { git(cwd, 'add', 'README.md'); git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message); return git(cwd, 'rev-parse', 'HEAD'); };
const review = (verdict = 'approve', items = []) => JSON.stringify({ schema: 'review.v1', subject: 'code', verdict, summary: 'Reviewed the branch', items });
const finding = { id: 'r1', severity: 'major', kind: 'bug', title: 'Fix guard', detail: 'Handle empty input', file: 'README.md', lines: [1] };

async function fixture(t, { command = 'test -f passed', humanReview = 'off' } = {}) {
  const h = await startHub();
  t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const a = makeRepo(path.join(h.tmp, 'checkout-a')), b = path.join(h.tmp, 'checkout-b');
  git(a, 'worktree', 'add', '-b', 'feature/task', b, 'main');
  fs.writeFileSync(path.join(b, 'README.md'), 'Feature committed before the run\n');
  const sha = commit(b, 'Implement feature');
  // Both chats report A; the implementation is deliberately in B (the PR #33 regression).
  await h.hook('claude', 'i', 'SessionStart', { cwd: a }); await h.hook('codex', 'r', 'SessionStart', { cwd: a });
  const res = await h.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:i', reviewer: 'codex:r' }, params: { task: 'Implement feature', branch: 'feature/task', base: 'main', testCommand: command, humanReview, maxRounds: 2 } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const id = res.body.id, handoff = { cwd: b, branch: 'feature/task', base: 'main', commit: sha };
  const run = () => h.api(`/api/runs/${id}`).then(r => r.body);
  const settled = async (predicate) => {
    const state = await h.until(s => predicate(s.runs.find(r => r.id === id)), 10000);
    const r = state.runs.find(r => r.id === id); assert.ok(predicate(r), h.log()); return r;
  };
  const complete = async (role, summary, extra = {}) => {
    const r = await run();
    let result;
    for (let n = 0; n < 20; n++) {
      result = await h.api(`/api/runs/${id}/executions/${r.execution.id}/complete`, { requestId: `${r.execution.id}-done`, role, summary, ...extra });
      if (result.status !== 409 || result.body.code !== 'busy') break;
      await sleep(80);
    }
    assert.equal(result.status, 200, JSON.stringify(result.body)); return result;
  };
  return { h, a, b, id, handoff, sha, run, settled, complete };
}

test('Git handoffs accept another checkout of the selected repository and reject inconsistent metadata', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-handoff-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = makeRepo(path.join(root, 'a')), b = path.join(root, 'b');
  git(a, 'worktree', 'add', '-b', 'feature/task', b, 'main');
  const plan = await planGitHandoff({ cwd: a, branch: 'feature/task', base: 'main', id: 'r1', flowId: 'implement-review' });
  const value = { cwd: b, branch: plan.branch, base: plan.base, commit: git(b, 'rev-parse', 'HEAD') };
  fs.writeFileSync(path.join(b, 'dirty.txt'), 'Other work remains local');
  assert.equal((await validateGitHandoff(value, plan)).cwd, fs.realpathSync(b));
  await assert.rejects(validateGitHandoff({ ...value, cwd: a }, plan), /reported checkout is on main/);
  await assert.rejects(validateGitHandoff({ ...value, commit: 'a'.repeat(40) }, plan), /cannot be read/);
  await assert.rejects(planGitHandoff({ cwd: root, id: 'r', flowId: 'f' }), /existing Git repository/);
  assert.equal((await planGitHandoff({ cwd: a, id: 'r1', flowId: 'f' })).branch, 'codex/f-r1');
  assert.deepEqual(parseGitHandoff('Done\n```git-handoff\n' + JSON.stringify(value) + '\n```'), value);
});

test('MCP/API completion and Stop handoffs test B, review pre-run commits, and keep review commits after dirty edits', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.a, 'passed'), 'would incorrectly pass A');
  await f.complete('implementer', 'Feature implemented', { git: f.handoff });
  let r = await f.settled(r => r.step === 'implement' && r.visits.implement === 2);
  assert.equal(r.execution.retryReason, 'tests'); assert.equal(r.visits.review, undefined);
  assert.equal(r.lastChecks.find(c => c.id === 'tests').context.cwd, fs.realpathSync(f.b));
  fs.writeFileSync(path.join(f.b, 'passed'), 'pass B');
  await f.h.hook('claude', 'i', 'UserPromptSubmit', { cwd: f.a, prompt: 'repair' });
  await f.h.hook('claude', 'i', 'Stop', { cwd: f.a, last_assistant_message: 'Complete feature, verified\n```git-handoff\n' + JSON.stringify(f.handoff) + '\n```' });
  r = await f.settled(r => r.step === 'review');
  const xid = r.execution.id;
  const files = await f.h.api(`/api/runs/${f.id}/review-files?execution=${xid}`);
  assert.equal(files.status, 200); assert.deepEqual(files.body.files.map(f => f.path), ['README.md']);
  assert.deepEqual(files.body.files[0].lines, { added: 1, removed: 1 });
  const patch = await f.h.api(`/api/runs/${f.id}/review-diff?execution=${xid}&path=README.md`);
  assert.match(patch.body.lines.map(l => l.text).join('\n'), /Feature committed before the run/);
  fs.writeFileSync(path.join(f.b, 'README.md'), 'Local changes while reviewing\n');
  const source = await f.h.api(`/api/runs/${f.id}/review-source?execution=${xid}&path=README.md&from=1&to=3`);
  assert.equal(source.body.lines[0].text, 'Feature committed before the run');
  await f.complete('reviewer', JSON.stringify({ ...JSON.parse(review()), reviewedCommit: f.sha }));
  r = await f.settled(r => r.status === 'done');
  assert.equal(r.outcome, 'approved'); assert.equal(r.artifacts.reviews[0].reviewedCommit, f.sha);
  assert.equal(r.gate, undefined); assert.ok(!fs.existsSync(path.join(f.h.tmp, 'hub', 'artifacts', 'blobs')));
});

test('a manual retry after the run ends resolves an old failure on current code without changing its handoff or outcome', async t => {
  const f = await fixture(t);
  await f.complete('implementer', 'Implementation with a failing check', { git: f.handoff });
  let r = await f.settled(r => r.execution?.retryReason === 'tests');
  assert.equal(r.lastChecks.find(c => c.id === 'tests').pass, false);
  assert.equal((await f.h.api(`/api/runs/${f.id}/stop`, {})).status, 200);
  fs.writeFileSync(path.join(f.b, 'README.md'), 'Later repair\n');
  const current = commit(f.b, 'Repair implementation');
  fs.writeFileSync(path.join(f.b, 'passed'), 'Now passes in the original check folder');
  const retry = await f.h.api(`/api/runs/${f.id}/retry-checks`, { step: 'implement', checkId: 'tests' });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.checks[0].pass, true); assert.equal(retry.body.checks[0].commit, current);
  assert.equal(retry.body.checks[0].context.cwd, fs.realpathSync(f.b));
  assert.equal(retry.body.open.length, 0); assert.equal(retry.body.effects[0].effect, 'resolved');
  r = await f.run(); assert.equal(r.status, 'stopped'); assert.equal(r.outcome, 'stopped');
  assert.equal(r.git.commit, f.sha); assert.equal(r.stepMessages.implement.git.commit, f.sha);
});

test('missing handoff returns to Implement before tests and format repair repeats Review without spending a round', async t => {
  const f = await fixture(t, { command: 'true', humanReview: 'findings' });
  await f.complete('implementer', 'Done without Git metadata');
  let r = await f.settled(r => r.execution?.retryReason === 'handoff');
  assert.equal(r.lastChecks.length, 1); assert.equal(r.lastChecks[0].id, 'git-handoff');
  await f.complete('implementer', 'Done with metadata', { git: f.handoff });
  r = await f.settled(r => r.step === 'review');
  const target = r.execution.git;
  await f.complete('reviewer', '```json\n{"schema":"review.v1","verdict":"oops"}\n```');
  r = await f.settled(r => r.execution?.retryReason === 'format');
  assert.equal(r.step, 'review'); assert.equal(r.rounds.review, 1); assert.deepEqual(r.execution.git, target);
  await f.complete('reviewer', review('changes_requested', [finding]));
  r = await f.settled(r => r.status === 'paused');
  assert.equal(r.step, 'review-human'); assert.equal(r.gate.step, 'review');
  const edited = { ...r.gate.review, items: [{ ...finding, detail: 'Owner amended: empty strings too' }] };
  assert.equal((await f.h.api(`/api/runs/${f.id}/gate`, { action: 'pass', review: edited })).status, 200);
  r = await f.settled(r => r.step === 'implement' && r.execution.retryReason === 'findings');
  const session = await f.h.api('/api/sessions/claude:i');
  assert.ok(session.body.outbox.some(m => m.text.includes('Owner amended: empty strings too')));
});

test('source cleanup previews then purges only source rows and the dedicated blob directory', async t => {
  const f = await fixture(t, { command: 'true' });
  await f.complete('implementer', 'Implemented', { git: f.handoff });
  await f.settled(r => r.step === 'review');
  await f.complete('reviewer', review());
  await f.settled(r => r.status === 'done');
  assert.equal((await f.h.api('/api/board', { requestId: 'cleanup-learning', kind: 'learning', title: 'Keep this', body: 'Unrelated board history', repos: [f.a] })).status, 200);
  await f.h.stop();
  const dbPath = path.join(f.h.tmp, 'hub', 'state.db'); const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO usage_events VALUES (?, ?, ?, ?, ?, ?, ?)').run('claude:i', 'cleanup-usage', Date.now(), 'fixture-model', f.id, 'implementer', '{"input":100}');
  const retained = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('workspace_snapshots','blob_refs') ORDER BY name").all().map(t => t.name);
  const data = connection => Object.fromEntries(retained.map(table => [table, connection.prepare(`SELECT * FROM "${table}"`).all()]));
  const before = data(db);
  db.prepare('INSERT INTO workspace_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('legacy', f.id, null, 'implementer', 'claude:i', 'old-workspace', f.b, 'review', 'ready', 1, 3, '{}', Date.now());
  db.prepare('INSERT INTO blob_refs VALUES (?, ?, ?)').run('legacy', 'a'.repeat(64), 3);
  db.close();
  const dir = path.join(f.h.tmp, 'hub', 'artifacts', 'blobs', 'aa'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'a'.repeat(64)), 'old');
  const preview = cleanupSourceSnapshots(path.join(f.h.tmp, 'hub'));
  assert.equal(preview.apply, false); assert.equal(preview.tables.blob_refs, 1); assert.equal(preview.tables.workspace_snapshots, 1); assert.equal(preview.files.length, 1); assert.ok(fs.existsSync(dir));
  cleanupSourceSnapshots(path.join(f.h.tmp, 'hub'), { apply: true });
  assert.ok(!fs.existsSync(dir));
  const verify = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(verify.prepare('SELECT count(*) n FROM blob_refs').get().n, 0);
  assert.equal(verify.prepare('SELECT count(*) n FROM workspace_snapshots').get().n, 0);
  assert.deepEqual(data(verify), before, 'every unrelated table, including messages, artifacts, usage, boards and saved flow definitions, is preserved');
  verify.close();
});

test('automatic test discovery never borrows the reviewer checkout command for a Git handoff', async t => {
  const f = await fixture(t, { command: '' });
  fs.writeFileSync(path.join(f.a, 'package.json'), JSON.stringify({ scripts: { test: 'exit 1' } }));
  await f.complete('implementer', 'No test runner in the implementation checkout', { git: f.handoff });
  const r = await f.settled(r => r.step === 'review');
  const c = r.lastChecks.find(c => c.id === 'tests');
  assert.equal(c.skipped, true); assert.equal(c.detail, 'No tests configured');
  assert.equal(c.context.cwd, fs.realpathSync(f.b)); assert.equal(c.context.command, '');
});

test('a reported subdirectory cannot skip root test discovery or narrow the branch review', async t => {
  const f = await fixture(t, { command: '' });
  fs.mkdirSync(path.join(f.b, 'packages', 'app'), { recursive: true });
  fs.writeFileSync(path.join(f.b, 'package.json'), JSON.stringify({ scripts: { test: 'test -f root-passed' } }));
  const handoff = { ...f.handoff, cwd: path.join(f.b, 'packages', 'app') };
  await f.complete('implementer', 'Reported a project subdirectory', { git: handoff });
  let r = await f.settled(r => r.step === 'implement' && r.execution?.retryReason === 'tests');
  let check = r.lastChecks.find(c => c.id === 'tests');
  assert.equal(check.context.cwd, fs.realpathSync(f.b)); assert.equal(check.context.command, 'npm test'); assert.equal(check.pass, false);
  fs.writeFileSync(path.join(f.b, 'root-passed'), 'root tests now pass');
  await f.complete('implementer', 'Root tests repaired', { git: handoff });
  r = await f.settled(r => r.step === 'review');
  const files = await f.h.api(`/api/runs/${f.id}/review-files?execution=${r.execution.id}`);
  assert.deepEqual(files.body.files.map(f => f.path), ['README.md']);
});

test('a retired source-change gate keeps the submitted review, bindings and configured human decision', async t => {
  for (const mode of ['off', 'all']) {
    const f = await fixture(t, { command: 'true', humanReview: 'all' });
    await f.complete('implementer', 'Committed implementation', { git: f.handoff });
    await f.settled(r => r.step === 'review');
    await f.complete('reviewer', review('changes_requested', [finding]));
    let r = await f.settled(r => r.status === 'paused');
    const revision = r.artifacts.reviews[0].revisionId;
    await f.h.stop();
    const db = new DatabaseSync(path.join(f.h.tmp, 'hub', 'state.db'));
    const saved = JSON.parse(db.prepare('SELECT data FROM runs WHERE id = ?').get(f.id).data);
    saved.step = 'review'; saved.params.humanReview = mode;
    saved.gate = { ...saved.gate, kind: 'evidence', artifact: saved.lastArtifact, snapshotId: 'old-source-copy', verification: { state: 'drift', changed: [{ path: 'README.md' }] } };
    db.prepare('UPDATE runs SET data = ? WHERE id = ?').run(JSON.stringify(saved), f.id); db.close();
    const restarted = await startHub({ home: f.h.tmp });
    try {
      const state = await restarted.until(s => s.runs.find(x => x.id === f.id)?.history.some(h => h.event === 'source-gate-retired'));
      r = state.runs.find(x => x.id === f.id);
      assert.equal(state.runs.length, 1, 'no replacement workflow');
      assert.deepEqual(r.bindings, { implementer: 'claude:i', reviewer: 'codex:r' });
      assert.equal(r.artifacts.reviews[0].revisionId, revision);
      assert.equal(r.artifacts.reviews[0].verdict, 'changes_requested');
      assert.equal(r.step, mode === 'off' ? 'implement' : 'review-human');
      assert.equal(r.status, mode === 'off' ? 'running' : 'paused');
      assert.ok(!fs.existsSync(path.join(f.h.tmp, 'hub', 'artifacts', 'blobs')));
    } finally { await restarted.stop(); }
  }
});

test('Git source readers follow rename sides and never follow a replaced source-store directory during cleanup', async t => {
  const f = await fixture(t, { command: 'true' });
  // Rename the unchanged base file so Git can recognize it across the whole branch diff.
  fs.writeFileSync(path.join(f.b, 'README.md'), git(f.b, 'show', 'main:README.md') + '\n');
  commit(f.b, 'Restore original contents before rename');
  git(f.b, 'mv', 'README.md', 'renamed.md');
  git(f.b, '-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-qm', 'Rename feature file');
  const sha = git(f.b, 'rev-parse', 'HEAD');
  await f.complete('implementer', 'Renamed the file', { git: { ...f.handoff, commit: sha } });
  const r = await f.settled(r => r.step === 'review' && r.execution?.git);
  const files = await f.h.api(`/api/runs/${f.id}/review-files?execution=${r.execution.id}`);
  assert.deepEqual(files.body.files[0].lines, { added: 0, removed: 0 });
  assert.equal(files.body.files[0].oldPath, 'README.md');
  const q = `execution=${r.execution.id}&path=renamed.md`;
  const diff = await f.h.api(`/api/runs/${f.id}/review-diff?${q}`);
  assert.equal(diff.status, 200); assert.match(diff.body.lines.map(l => l.text).join('\n'), /rename from README.md/);
  const before = await f.h.api(`/api/runs/${f.id}/review-source?${q}&side=before&from=1&to=1`);
  assert.equal(before.status, 200); assert.equal(before.body.lines[0].text, '# t');
  assert.equal((await f.h.api(`/api/runs/${f.id}/review-source?execution=${r.execution.id}&path=../nope`)).status, 400);
  await f.h.stop();
  const home = path.join(f.h.tmp, 'hub'), other = path.join(f.h.tmp, 'other');
  fs.mkdirSync(path.join(other, 'blobs'), { recursive: true }); fs.writeFileSync(path.join(other, 'blobs', 'keep'), 'unrelated');
  fs.symlinkSync(other, path.join(home, 'artifacts'), 'dir');
  assert.throws(() => cleanupSourceSnapshots(home, { apply: true }), /symlink/);
  assert.equal(fs.readFileSync(path.join(other, 'blobs', 'keep'), 'utf8'), 'unrelated');
});

test('subdirectory handoffs review the checkout root and retain explicit project test intent across worktrees', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-project-handoff-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = makeRepo(path.join(root, 'a')), b = path.join(root, 'b');
  fs.mkdirSync(path.join(a, 'packages', 'app'), { recursive: true });
  fs.writeFileSync(path.join(a, 'packages', 'app', 'package.json'), JSON.stringify({ scripts: { test: 'true' } }));
  git(a, 'add', '.'); git(a, '-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-qm', 'Add project');
  git(a, 'worktree', 'add', '-b', 'feature/task', b, 'main');
  const plan = await planGitHandoff({ cwd: path.join(a, 'packages', 'app'), branch: 'feature/task', base: 'main', id: 'r1', flowId: 'f' });
  assert.equal(plan.cwd, fs.realpathSync(a)); assert.equal(plan.projectCwd, fs.realpathSync(path.join(a, 'packages', 'app')));
  const handoff = await validateGitHandoff({ cwd: path.join(b, 'packages', 'app'), branch: plan.branch, base: plan.base, commit: git(b, 'rev-parse', 'HEAD') }, plan);
  assert.equal(handoff.cwd, fs.realpathSync(b)); assert.equal(handoff.projectCwd, fs.realpathSync(path.join(b, 'packages', 'app')));
  const rootPlan = await planGitHandoff({ cwd: a, branch: 'feature/task', base: 'main', id: 'r1', flowId: 'f' });
  const normalized = await validateGitHandoff({ ...handoff, cwd: path.join(b, 'packages', 'app') }, rootPlan);
  assert.equal(normalized.cwd, fs.realpathSync(b)); assert.equal(normalized.projectCwd, undefined);
});

test('review plans resolve existing remote-only branches and bases without fetching or changing HEAD', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-remote-handoff-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = makeRepo(path.join(root, 'repo'));
  const base = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'README.md'), 'Remote feature\n'); const feature = commit(repo, 'Feature');
  git(repo, 'update-ref', 'refs/remotes/origin/feature/task', feature);
  git(repo, 'update-ref', 'refs/remotes/origin/main', base);
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(repo, 'switch', '--detach', base); git(repo, 'branch', '-D', 'main');
  const plan = await planGitHandoff({ cwd: repo, branch: 'feature/task', mode: 'review', id: 'r1', flowId: 'review' });
  assert.equal(plan.branchRef, 'refs/remotes/origin/feature/task'); assert.equal(plan.baseRef, 'refs/remotes/origin/main');
  const handoff = await existingGitHandoff(plan);
  assert.equal(handoff.commit, feature); assert.equal(handoff.baseCommit, base); assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
  const explicit = await planGitHandoff({ cwd: repo, branch: 'origin/feature/task', mode: 'review', id: 'r2', flowId: 'review' });
  assert.equal(explicit.branch, 'feature/task');
  assert.equal((await existingGitHandoff(explicit)).commit, feature);
  await assert.rejects(planGitHandoff({ cwd: repo, branch: 'task', mode: 'review', id: 'r2', flowId: 'review' }), /not available locally/);
  git(repo, 'update-ref', 'refs/remotes/other/feature/task', feature);
  await assert.rejects(planGitHandoff({ cwd: repo, branch: 'feature/task', mode: 'review', id: 'r3', flowId: 'review' }), /multiple remotes/);
});

test('document review instructions assess committed plan and design content against existing code', () => {
  const run = { gitPlan: { cwd: '/repo', branch: 'feature/docs', base: 'main', existing: true }, transport: 'mcp' };
  for (const subject of ['plan', 'design']) {
    const prompt = gitInstructions(run, { git: 'review', reviewSubject: subject });
    assert.match(prompt, new RegExp(`Review the committed ${subject} against the repository`));
    assert.match(prompt, /even when no implementation code changed/); assert.match(prompt, /reviewedCommit/);
  }
  assert.match(gitInstructions(run, { git: 'commit' }), /Git work handoff/);
  assert.match(gitInstructions(run, { git: 'commit' }), /A separate worktree is optional/);
  for (const cooperative of [{ flow: { collaboration: { mode: 'board' } } }, { collaborationStage: 'verify' }]) {
    const prompt = gitInstructions({ ...run, ...cooperative }, { git: 'prepare' });
    assert.match(prompt, /All cooperative roles share the selected checkout/);
    assert.doesNotMatch(prompt, /unless the task requires another checkout/);
  }
});

test('source cleanup refuses to create a database and preserves legacy Git refs without certifying copied source', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-legacy-cleanup-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => cleanupSourceSnapshots(root, { apply: true }), /existing state.db/);
  assert.equal(fs.existsSync(path.join(root, 'state.db')), false);
  const db = new DatabaseSync(path.join(root, 'state.db'));
  db.exec('CREATE TABLE workspace_snapshots (id TEXT, run_id TEXT, execution_id TEXT, path TEXT, manifest TEXT); CREATE TABLE step_executions (id TEXT, run_id TEXT, effects TEXT, evidence TEXT); CREATE TABLE runs (id TEXT, data TEXT); CREATE TABLE blob_refs (ref TEXT);');
  const captured = { workspace: { repo: { root: '/repo', main: '/repo' } }, scope: { ref: 'a'.repeat(40) }, base: { commit: 'a'.repeat(40), ref: 'main' }, head: { commit: 'b'.repeat(40), branch: 'feature/task' }, files: [{ path: 'README.md', after: { hash: 'different-uncommitted-source' } }] };
  db.prepare('INSERT INTO workspace_snapshots VALUES (?,?,?,?,?)').run('old-copy', 'run', 'review', '/repo/pkg', JSON.stringify(captured));
  db.prepare('INSERT INTO step_executions VALUES (?,?,?,?)').run('review', 'run', '{"state":"checked"}', '{"snapshotId":"old-copy"}');
  db.prepare('INSERT INTO step_executions VALUES (?,?,?,?)').run('repair', 'run', '{}', '{"snapshotId":"old-copy"}');
  db.prepare('INSERT INTO runs VALUES (?,?)').run('run', JSON.stringify({ history: [{ event: 'snapshot', snapshot: 'old-copy', execution: 'review' }] })); db.close();
  const report = cleanupSourceSnapshots(root, { apply: true });
  assert.equal(report.preserved.snapshotsWithGit, 1); assert.equal(report.preserved.executionsUpdated, 2);
  const check = new DatabaseSync(path.join(root, 'state.db'), { readOnly: true });
  for (const row of check.prepare('SELECT effects FROM step_executions').all()) {
    const effects = JSON.parse(row.effects); assert.equal(effects.git, undefined);
    assert.equal(effects.legacyGit.commit, captured.head.commit); assert.equal(effects.legacyGit.baseCommit, captured.scope.ref);
    assert.equal(effects.legacyGit.exactReviewedSource, false); assert.match(effects.legacyGit.sourceNote, /uncommitted/);
  }
  const run = JSON.parse(check.prepare('SELECT data FROM runs').get().data);
  assert.equal(run.git, undefined); assert.equal(run.history[0].legacyGit.commit, captured.head.commit);
  assert.equal(check.prepare('SELECT count(*) n FROM workspace_snapshots').get().n, 0); check.close();
});

test('design and plan documents are committed, reviewed, revised, and continued on the same branch', async t => {
  const h = await startHub(); t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const writer = makeRepo(path.join(h.tmp, 'writer')), other = makeRepo(path.join(h.tmp, 'other'));
  await h.hook('claude', 'author', 'SessionStart', { cwd: writer });
  await h.hook('claude', 'implementer', 'SessionStart', { cwd: other });
  await h.hook('codex', 'reviewer', 'SessionStart', { cwd: other });
  const designFile = 'docs/proposals/custom-design.md', planFile = 'docs/proposals/custom-plan.md';
  const designs = title => ({ schema: 'design.v1', title, problem: 'Review the repository before implementation.', context: 'Current source is a README.', constraints: ['No product code yet'], options: [{ name: 'document', summary: 'Commit the decision', pros: ['Reviewable'], cons: [] }], decision: { option: 'document', rationale: 'Keep the design in Git' }, components: [{ name: 'README', responsibility: 'Explain behavior', interfaces: [], files: ['README.md'] }], dataFlow: ['Design then plan then implement'], risks: [], openQuestions: [], acceptance: ['Design is committed'] });
  const plans = title => ({ schema: 'plan.v1', title, goal: 'Implement the approved design.', assumptions: ['Design is approved'], steps: [{ id: 's1', title: 'Update README', files: [{ path: 'README.md', change: 'Update explanation' }], details: 'Follow the committed design.', verify: 'true', dependsOn: [] }], verification: ['true'], risks: [], openQuestions: [] });
  const state = async id => (await h.api(`/api/runs/${id}`)).body;
  const reach = async (id, predicate) => { const s = await h.until(s => predicate(s.runs.find(r => r.id === id)), 10_000); const r = s.runs.find(r => r.id === id); assert.ok(predicate(r), JSON.stringify(r)); return r; };
  const complete = async (id, role, artifact, handoff) => {
    const r = await state(id); let result;
    for (let n = 0; n < 20; n++) {
      result = await h.api(`/api/runs/${id}/executions/${r.execution.id}/complete`, { requestId: `${r.execution.id}-complete`, role, summary: JSON.stringify(artifact), ...(handoff ? { git: handoff } : {}) });
      if (result.status !== 409 || result.body.code !== 'busy') break; await sleep(50);
    }
    assert.equal(result.status, 200, JSON.stringify(result.body));
  };
  const writeDocument = (file, title, branch) => {
    fs.mkdirSync(path.dirname(path.join(writer, file)), { recursive: true }); fs.writeFileSync(path.join(writer, file), `# ${title}\n\nRepository: README.md\n`);
    git(writer, 'add', file); git(writer, '-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-qm', title);
    return { cwd: writer, branch, base: 'main', commit: git(writer, 'rev-parse', 'HEAD') };
  };
  const proposed = await h.api('/api/runs', { flowId: 'design-review', bindings: { architect: 'claude:author', reviewer: 'codex:reviewer' }, params: { task: 'Design README behavior', designFile, base: 'main', humanReview: 'off' } });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body)); const designId = proposed.body.id;
  const designRun = await state(designId), branch = designRun.gitPlan.branch;
  assert.equal(designRun.gitPlan.cwd, fs.realpathSync(writer)); git(writer, 'switch', '-c', branch, 'main');
  let handoff = writeDocument(designFile, 'Initial design', branch);
  await complete(designId, 'architect', designs('Initial design'), handoff);
  let r = await reach(designId, r => r.step === 'design-review' && r.execution?.git);
  assert.equal(r.execution.git.commit, handoff.commit); assert.equal(r.execution.git.cwd, fs.realpathSync(writer));
  let source = await h.api(`/api/runs/${designId}/review-source?execution=${r.execution.id}&path=${designFile}`);
  assert.equal(source.status, 200); assert.equal(source.body.lines[0].text, '# Initial design');
  await complete(designId, 'reviewer', { ...JSON.parse(review('changes_requested', [{ ...finding, file: designFile }])), subject: 'design', reviewedCommit: handoff.commit });
  await reach(designId, r => r.step === 'design' && r.execution?.retryReason === 'findings');
  handoff = writeDocument(designFile, 'Revised design', branch); await complete(designId, 'architect', designs('Revised design'), handoff);
  r = await reach(designId, r => r.step === 'design-review' && r.execution?.git?.commit === handoff.commit);
  await complete(designId, 'reviewer', { ...JSON.parse(review()), subject: 'design', reviewedCommit: handoff.commit });
  r = await reach(designId, r => r.status === 'done'); assert.equal(r.outcome, 'approved'); assert.equal(r.artifacts.design.value.title, 'Revised design');
  const designCommit = handoff.commit;
  const planned = await h.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: 'claude:author', implementer: 'claude:implementer', reviewer: 'codex:reviewer' }, params: { task: 'Implement approved README design', branch, base: 'main', designFile, planFile, testCommand: 'true', humanReview: 'off' } });
  assert.equal(planned.status, 200, JSON.stringify(planned.body)); const planId = planned.body.id;
  assert.equal((await state(planId)).gitPlan.cwd, fs.realpathSync(writer), 'planner owns the document checkout even when implementer chat has another folder');
  handoff = writeDocument(planFile, 'Initial plan', branch); await complete(planId, 'planner', plans('Initial plan'), handoff);
  r = await reach(planId, r => r.step === 'plan-review' && r.execution?.git?.commit === handoff.commit);
  source = await h.api(`/api/runs/${planId}/review-source?execution=${r.execution.id}&path=${designFile}`);
  assert.equal(source.body.lines[0].text, '# Revised design');
  await complete(planId, 'reviewer', { ...JSON.parse(review('changes_requested', [{ ...finding, file: planFile, step: 's1' }])), subject: 'plan', reviewedCommit: handoff.commit });
  await reach(planId, r => r.step === 'plan' && r.execution?.retryReason === 'findings');
  handoff = writeDocument(planFile, 'Revised plan', branch); await complete(planId, 'planner', plans('Revised plan'), handoff);
  r = await reach(planId, r => r.step === 'plan-review' && r.execution?.git?.commit === handoff.commit);
  await complete(planId, 'reviewer', { ...JSON.parse(review()), subject: 'plan', reviewedCommit: handoff.commit });
  await reach(planId, r => r.step === 'implement');
  fs.writeFileSync(path.join(writer, 'README.md'), 'Implemented approved design and plan\n'); handoff = { ...handoff, commit: commit(writer, 'Implement approved documents') };
  await complete(planId, 'implementer', { result: 'Implemented the plan' }, handoff);
  r = await reach(planId, r => r.step === 'review' && r.execution?.git?.commit === handoff.commit);
  const files = await h.api(`/api/runs/${planId}/review-files?execution=${r.execution.id}`);
  assert.deepEqual(files.body.files.map(f => f.path), ['README.md', designFile, planFile]);
  await complete(planId, 'reviewer', { ...JSON.parse(review()), reviewedCommit: handoff.commit });
  r = await reach(planId, r => r.status === 'done'); assert.equal(r.outcome, 'approved');
  assert.equal(r.artifacts.plan.value.title, 'Revised plan'); assert.equal(git(writer, 'branch', '--show-current'), branch);
  assert.equal(git(writer, 'merge-base', '--is-ancestor', designCommit, 'HEAD'), '');
  assert.match(git(writer, 'show', `HEAD:${planFile}`), /Revised plan/);
});

test('a migrated paused review retains labeled Git context on execution, gate and history after source cleanup', async t => {
  const f = await fixture(t, { command: 'true', humanReview: 'all' });
  await f.complete('implementer', 'Implemented', { git: f.handoff });
  const active = await f.settled(r => r.step === 'review' && r.execution?.git);
  const xid = active.execution.id;
  await f.complete('reviewer', review('changes_requested', [finding]));
  await f.settled(r => r.status === 'paused'); await f.h.stop();
  // Seed the actual v12 tables from the paused fixture. Changing user_version on today's schema
  // would leave later columns in place and cause the next structural migration to run twice.
  const legacy = path.join(f.h.tmp, 'legacy'), home = path.join(legacy, 'hub'), database = path.join(home, 'state.db');
  fs.mkdirSync(home, { recursive: true });
  const db = new DatabaseSync(database);
  db.prepare('ATTACH DATABASE ? AS fixture').run(path.join(f.h.tmp, 'hub', 'state.db'));
  db.exec('PRAGMA foreign_keys=OFF; BEGIN');
  for (const sql of MIGRATION_SQL.slice(0, 12)) db.exec(sql);
  for (const { name } of db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    const cols = db.prepare("SELECT name FROM pragma_table_info(?, 'main')").all(name).map(c => `"${c.name}"`).join(', ');
    db.exec(`INSERT INTO main."${name}" (${cols}) SELECT ${cols} FROM fixture."${name}"`);
  }
  const saved = JSON.parse(db.prepare('SELECT data FROM runs WHERE id = ?').get(f.id).data);
  delete saved.git; delete saved.execution.git; delete saved.gate.git;
  for (const entry of saved.artifacts.reviews) { delete entry.git; delete entry.reviewedCommit; entry.snapshotId = 'legacy-review-copy'; }
  saved.gate.snapshotId = 'legacy-review-copy'; saved.history.push({ event: 'snapshot', execution: xid, snapshot: 'legacy-review-copy' });
  const effects = JSON.parse(db.prepare('SELECT effects FROM step_executions WHERE id = ?').get(xid).effects); delete effects.git;
  db.prepare('UPDATE step_executions SET effects = ?, evidence = ? WHERE id = ?').run(JSON.stringify(effects), JSON.stringify({ snapshotId: 'legacy-review-copy' }), xid);
  db.prepare('UPDATE runs SET data = ? WHERE id = ?').run(JSON.stringify(saved), f.id);
  const manifest = { workspace: { repo: { root: fs.realpathSync(f.b), main: fs.realpathSync(f.a) } }, head: { commit: f.sha, branch: f.handoff.branch }, scope: { ref: f.sha }, base: { commit: git(f.b, 'rev-parse', 'main'), ref: 'main' }, files: [{ path: 'README.md', after: { hash: 'copied-dirty-content' } }] };
  db.prepare('INSERT INTO workspace_snapshots (id,run_id,execution_id,path,kind,state,files,bytes,manifest,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run('legacy-review-copy', f.id, xid, f.b, 'git', 'complete', 1, 3, JSON.stringify(manifest), Date.now());
  db.exec('PRAGMA user_version = 12; COMMIT'); db.close();
  const restarted = await startHub({ home: legacy });
  try {
    let state = await restarted.api(`/api/runs/${f.id}`); assert.equal(state.status, 200);
    const r = state.body; assert.equal(r.status, 'paused'); assert.equal(r.gate.kind, undefined, 'ordinary human review remains paused');
    for (const entry of [r.execution, r.gate, r.artifacts.reviews.at(-1)]) {
      assert.equal(entry.git, undefined); assert.equal(entry.legacyGit.commit, f.sha); assert.equal(entry.legacyGit.exactReviewedSource, false);
    }
    assert.equal(r.artifacts.reviews.at(-1).reviewedCommit, undefined);
    const diff = await restarted.api(`/api/runs/${f.id}/review-diff?execution=${xid}&path=README.md`);
    assert.equal(diff.status, 200); assert.match(diff.body.lines.map(l => l.text).join('\n'), /Feature committed before the run/);
    let source = await restarted.api(`/api/runs/${f.id}/review-source?execution=${xid}&path=README.md`);
    assert.equal(source.status, 200); assert.equal(source.body.sourceKind, 'legacy-commit-context'); assert.equal(source.body.lines[0].text, 'Feature committed before the run');
    await restarted.stop(); cleanupSourceSnapshots(home, { apply: true });
    const verify = new DatabaseSync(database, { readOnly: true });
    assert.equal(verify.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.deepEqual(verify.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(verify.prepare('SELECT count(*) n FROM workspace_snapshots').get().n, 0); verify.close();
    // Reader references are durable execution metadata and remain after all old source copies are removed.
    const clean = await startHub({ home: legacy });
    try {
      source = await clean.api(`/api/runs/${f.id}/review-source?execution=${xid}&path=README.md`);
      assert.equal(source.status, 200); assert.equal(source.body.exactReviewedSource, false); assert.match(source.body.sourceNote, /do not reconstruct/);
    } finally { await clean.stop(); }
  } finally { await restarted.stop(); }
});
