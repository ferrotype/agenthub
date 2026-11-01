import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { startHub, makeRepo, sleep } from '../helpers.mjs';
import { planGitHandoff, validateGitHandoff, parseGitHandoff } from '../../server/flows/git-handoff.mjs';
import { cleanupSourceSnapshots } from '../../cli/cleanup-source-snapshots.mjs';
import { previewGitFlowUpgrade } from '../../cli/preview-git-flow-upgrade.mjs';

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

test('saved-flow upgrades are previews and retain custom defaults without rewriting the source', () => {
  const old = { id: 'my-review', name: 'My review', description: 'Customized', hold: true, roles: { implementer: { label: 'Builder' }, reviewer: { label: 'Reader' } }, params: { testCommand: { type: 'text', default: 'make check' } }, steps: [{ id: 'review', evidence: { role: 'implementer' } }] };
  const original = structuredClone(old);
  const audit = previewGitFlowUpgrade(old);
  assert.equal(audit.needsUpgrade, true); assert.deepEqual(old, original);
  assert.equal(audit.proposal.git.role, 'implementer'); assert.equal(audit.proposal.params.testCommand.default, 'make check');
  assert.deepEqual(audit.proposal.roles, old.roles); assert.equal(audit.proposal.hold, true);
  assert.ok(!audit.proposal.steps.some(s => s.evidence || s.id === 'fix-tests'));
  assert.equal(previewGitFlowUpgrade(audit.proposal).needsUpgrade, false);
  assert.equal(previewGitFlowUpgrade({ ...old, steps: [{ id: 'review', evidence: { role: 'custom' } }] }).proposal, null);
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
