// Check provenance and re-verification (coordination plan, slice B): a command check records what it ran
// against; a message check says it judged the recorded turn; a retry is a new attempt that leaves every
// earlier result and the run's outcome as they were.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startHub, makeRepo } from './helpers.mjs';
import { runOf, openOf, flow, setup, answer, checksDone } from './check-helpers.mjs';

test('a command check records commit, tree fingerprint, timing and whether the tree changed under it; a message check judges the turn; a retry is a new attempt with its own provenance', async () => {
  const H = await startHub();
  try {
    const repo = makeRepo(path.join(H.tmp, 'repo'));
    fs.writeFileSync(path.join(repo, 'pass.flag'), '');
    const defs = {
      tests: { type: 'shell', label: 'Tests pass', command: 'test -f pass.flag', cwd: repo },
      writer: { type: 'shell', label: 'Writes a file', command: 'echo x > made-by-check.txt', cwd: repo },
      clean: { type: 'git-clean', label: 'Clean tree', cwd: repo },
      ok: { type: 'regex', label: 'Says OK', pattern: 'OK' },
    };
    const { run, I } = await setup(H, flow('ch-a', ['tests', 'writer', 'clean', 'ok'], defs));
    const r = await answer(H, run.id, I, 'implement', 'OK implemented', checksDone(1));
    const round = r.history.find((h) => h.event === 'checks');
    const [tests, writer, clean, ok] = round.checks;
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim();
    assert.equal(tests.verifies, 'workspace'); assert.equal(tests.pass, true);
    const p = tests.provenance;
    assert.equal(p.commit, head);
    assert.match(p.fingerprint, /^[0-9a-f]{16}$/);
    assert.equal(p.dirty, 1, 'pass.flag is untracked');
    assert.equal(p.changedDuring, false);
    assert.ok(Number.isInteger(p.startedAt) && Number.isInteger(p.endedAt) && p.startedAt <= p.endedAt);
    assert.match(p.commandHash, /^[0-9a-f]{16}$/);
    assert.deepEqual(p.env, { platform: process.platform, arch: process.arch, node: process.version });
    assert.equal(writer.provenance.changedDuring, true, 'the command added a file to the tree');
    assert.equal(writer.provenance.dirty, 1, 'as it was when the command started');
    assert.equal(clean.verifies, 'workspace'); assert.equal(clean.pass, false, 'two untracked files by now');
    assert.equal(clean.provenance.commit, head); assert.equal(clean.provenance.dirty, 2);
    assert.equal(ok.verifies, 'message'); assert.equal(ok.provenance, undefined);
    assert.notEqual(tests.provenance.commandHash, writer.provenance.commandHash);
    // A retry re-runs the command on the tree as it is now: a new attempt, the first round untouched.
    const retry = await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement', checkId: 'tests' });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.checks.length, 1);
    assert.equal(retry.body.checks[0].verifies, 'workspace');
    assert.equal(retry.body.checks[0].provenance.commit, head);
    assert.equal(retry.body.checks[0].provenance.dirty, 2, 'today\'s tree, not the one the first round saw');
    const st = runOf((await H.api('/api/state')).body, run.id);
    const rounds = st.history.filter((h) => h.event === 'checks');
    assert.deepEqual(rounds.map((h) => !!h.retry), [false, true]);
    assert.deepEqual(rounds[0].checks.map((c) => c.pass), [true, true, false, true], 'the first round reads as it was recorded');
    assert.equal(rounds[0].checks[0].provenance.dirty, 1);
    // A retried message check says so.
    const again = await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement', checkId: 'ok' });
    assert.equal(again.body.checks[0].verifies, 'message');
    assert.equal(again.body.checks[0].provenance, undefined);
  } finally { await H.stop(); }
});

test('outside a Git repository a command check records null provenance fields, never a guess', async () => {
  const H = await startHub();
  try {
    const dir = path.join(H.tmp, 'plain'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'pass.flag'), '');
    const { run, I } = await setup(H, flow('ch-b', ['tests'], { tests: { type: 'shell', label: 'Tests pass', command: 'test -f pass.flag', cwd: dir } }));
    const r = await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    const c = r.history.find((h) => h.event === 'checks').checks[0];
    assert.equal(c.pass, true);
    assert.deepEqual({ commit: c.provenance.commit, fingerprint: c.provenance.fingerprint, dirty: c.provenance.dirty, changedDuring: c.provenance.changedDuring }, { commit: null, fingerprint: null, dirty: null, changedDuring: null });
    assert.match(c.provenance.commandHash, /^[0-9a-f]{16}$/);
    assert.equal(openOf(r).length, 0);
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ the fingerprint itself (no hub process)
import os from 'node:os';
import { workspaceProvenanceSync } from '../server/git.mjs';

test('workspace fingerprint: sensitive to a tracked edit of equal length, a rewritten untracked file and staged content; stable otherwise; unknown (null) when git cannot read the tree', () => {
  const repo = makeRepo(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-prov-')));
  const g = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  try {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), '1\n'); g(['add', '-A']); g(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'tracked']);
    const head = g(['rev-parse', 'HEAD']).toString().trim();
    const clean = workspaceProvenanceSync(repo);
    assert.deepEqual({ commit: clean.commit, dirty: clean.dirty }, { commit: head, dirty: 0 });
    assert.match(clean.fingerprint, /^[0-9a-f]{16}$/);
    assert.equal(workspaceProvenanceSync(repo).fingerprint, clean.fingerprint, 'stable across captures');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), '2\n');
    const edited = workspaceProvenanceSync(repo);
    assert.notEqual(edited.fingerprint, clean.fingerprint); assert.equal(edited.dirty, 1);
    fs.writeFileSync(path.join(repo, 'tracked.txt'), '3\n');
    const sameLength = workspaceProvenanceSync(repo);
    assert.notEqual(sameLength.fingerprint, edited.fingerprint, 'same line count, other content'); assert.equal(sameLength.dirty, 1);
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'a\n');
    const added = workspaceProvenanceSync(repo);
    assert.notEqual(added.fingerprint, sameLength.fingerprint); assert.equal(added.dirty, 2);
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'b\n');
    const rewritten = workspaceProvenanceSync(repo);
    assert.notEqual(rewritten.fingerprint, added.fingerprint, 'an existing untracked file with other content'); assert.equal(rewritten.dirty, 2);
    g(['add', 'tracked.txt']);
    const staged = workspaceProvenanceSync(repo);
    assert.notEqual(staged.fingerprint, rewritten.fingerprint, 'the index counts'); assert.equal(staged.dirty, 2);
    assert.equal(workspaceProvenanceSync(repo).fingerprint, staged.fingerprint, 'stable again');
    fs.mkdirSync(path.join(repo, 'with space')); fs.writeFileSync(path.join(repo, 'with space', 'x y.txt'), 'q\n');
    const spaced = workspaceProvenanceSync(repo);
    assert.notEqual(spaced.fingerprint, staged.fingerprint); assert.equal(spaced.dirty, 3, 'paths with spaces are entries like any other');
    // A read that fails inside the repository: unknown, not clean.
    fs.writeFileSync(path.join(repo, '.git', 'index'), 'not an index');
    const broken = workspaceProvenanceSync(repo);
    assert.deepEqual(broken, { commit: head, fingerprint: null, dirty: null });
    assert.deepEqual(workspaceProvenanceSync(path.join(repo, '..')), { commit: null, fingerprint: null, dirty: null }, 'outside a repository');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('changes during a check are detected by content, and an unreadable tree is recorded as unknown, never as unchanged', async () => {
  const H = await startHub();
  try {
    const repo = makeRepo(path.join(H.tmp, 'repo'));
    const g = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, 'tracked.txt'), '1\n'); g(['add', '-A']); g(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'tracked']);
    fs.writeFileSync(path.join(repo, 'tracked.txt'), '2\n'); // already modified before the checks run
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'a\n'); // already present, untracked
    const broken = makeRepo(path.join(H.tmp, 'broken'));
    fs.writeFileSync(path.join(broken, '.git', 'index'), 'not an index');
    const defs = {
      sameLength: { type: 'shell', label: 'Rewrites a modified file', command: 'echo 3 > tracked.txt', cwd: repo },
      untracked: { type: 'shell', label: 'Rewrites an untracked file', command: 'echo b > untracked.txt', cwd: repo },
      quiet: { type: 'shell', label: 'Changes nothing', command: 'true', cwd: repo },
      unreadable: { type: 'shell', label: 'Runs where git cannot read', command: 'true', cwd: broken },
    };
    const { run, I } = await setup(H, flow('ch-c', ['sameLength', 'untracked', 'quiet', 'unreadable'], defs));
    const r = await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    const [sameLength, untracked, quiet, unreadable] = r.history.find((h) => h.event === 'checks').checks;
    assert.equal(sameLength.pass, true); assert.equal(sameLength.provenance.dirty, 2);
    assert.equal(sameLength.provenance.changedDuring, true, 'a tracked file rewritten with the same line count');
    assert.equal(untracked.provenance.changedDuring, true, 'an untracked file rewritten in place');
    assert.equal(quiet.provenance.changedDuring, false);
    assert.deepEqual({ commit: typeof unreadable.provenance.commit, fingerprint: unreadable.provenance.fingerprint, dirty: unreadable.provenance.dirty, changedDuring: unreadable.provenance.changedDuring }, { commit: 'string', fingerprint: null, dirty: null, changedDuring: null }, 'an incomplete capture is unknown');
    assert.equal(openOf(r).length, 0);
  } finally { await H.stop(); }
});

test('workspace fingerprint: from a subdirectory it covers the whole tree; a repointed symlink counts; an entry it cannot capture makes it unknown', () => {
  const repo = makeRepo(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-prov-')));
  const g = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  const commit = (m) => { g(['add', '-A']); g(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', m]); };
  try {
    const sub = path.join(repo, 'wp-site'); fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'source.js'), '1\n');
    fs.symlinkSync('one', path.join(repo, 'link'));
    commit('tree');
    fs.writeFileSync(path.join(sub, 'source.js'), '2\n');
    const a = workspaceProvenanceSync(sub);
    assert.equal(a.dirty, 1);
    fs.writeFileSync(path.join(sub, 'source.js'), '3\n');
    const b = workspaceProvenanceSync(sub);
    assert.notEqual(b.fingerprint, a.fingerprint, 'an equal-length edit seen from the subdirectory');
    assert.equal(workspaceProvenanceSync(repo).fingerprint, b.fingerprint, 'the root and the subdirectory agree');
    fs.writeFileSync(path.join(sub, 'notes.txt'), 'a\n');
    const c = workspaceProvenanceSync(sub);
    assert.equal(c.dirty, 2);
    fs.writeFileSync(path.join(sub, 'notes.txt'), 'b\n');
    assert.notEqual(workspaceProvenanceSync(sub).fingerprint, c.fingerprint, 'an untracked file rewritten under the subdirectory');
    fs.unlinkSync(path.join(repo, 'link')); fs.symlinkSync('two', path.join(repo, 'link'));
    const d = workspaceProvenanceSync(sub);
    assert.equal(d.dirty, 3);
    fs.unlinkSync(path.join(repo, 'link')); fs.symlinkSync('three', path.join(repo, 'link'));
    const e = workspaceProvenanceSync(sub);
    assert.notEqual(e.fingerprint, d.fingerprint, 'an already modified symlink repointed again');
    assert.equal(e.dirty, 3);
    // git lists a nested repository as one untracked directory entry whose content this capture cannot read: unknown, not clean.
    const nested = path.join(repo, 'vendor'); fs.mkdirSync(nested);
    execFileSync('git', ['init', '-q', nested], { stdio: 'pipe' });
    const f = workspaceProvenanceSync(repo);
    assert.deepEqual({ fingerprint: f.fingerprint, dirty: f.dirty }, { fingerprint: null, dirty: null }, 'an entry that cannot be captured makes the tree unknown');
    fs.rmSync(nested, { recursive: true, force: true });
    assert.equal(workspaceProvenanceSync(repo).fingerprint, e.fingerprint);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a check running in a repository subdirectory, or repointing a symlink, still has its changes detected', async () => {
  const H = await startHub();
  try {
    const repo = makeRepo(path.join(H.tmp, 'repo'));
    const g = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    const sub = path.join(repo, 'wp-site'); fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'source.js'), '1\n');
    fs.symlinkSync('one', path.join(repo, 'link'));
    g(['add', '-A']); g(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'tree']);
    fs.writeFileSync(path.join(sub, 'source.js'), '2\n'); // already modified before the checks run
    fs.writeFileSync(path.join(sub, 'notes.txt'), 'a\n'); // already present, untracked
    fs.unlinkSync(path.join(repo, 'link')); fs.symlinkSync('two', path.join(repo, 'link')); // already repointed
    const defs = {
      subEdit: { type: 'shell', label: 'Rewrites a modified file from a subdirectory', command: 'echo 3 > source.js', cwd: sub },
      subUntracked: { type: 'shell', label: 'Rewrites an untracked file from a subdirectory', command: 'echo b > notes.txt', cwd: sub },
      relink: { type: 'shell', label: 'Repoints a symlink', command: 'ln -sfn three link', cwd: repo },
      quiet: { type: 'shell', label: 'Changes nothing', command: 'true', cwd: sub },
    };
    const { run, I } = await setup(H, flow('ch-d', ['subEdit', 'subUntracked', 'relink', 'quiet'], defs));
    const r = await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    const [subEdit, subUntracked, relink, quiet] = r.history.find((h) => h.event === 'checks').checks;
    assert.equal(subEdit.pass, true);
    assert.equal(subEdit.provenance.changedDuring, true, 'an equal-length edit made from the subdirectory');
    assert.equal(subUntracked.provenance.changedDuring, true, 'an untracked file rewritten from the subdirectory');
    assert.equal(relink.provenance.changedDuring, true, 'a modified symlink repointed again');
    assert.equal(quiet.provenance.changedDuring, false);
    assert.equal(quiet.provenance.dirty, 3, 'the whole tree, counted from the subdirectory');
    assert.equal(fs.readlinkSync(path.join(repo, 'link')), 'three');
  } finally { await H.stop(); }
});
