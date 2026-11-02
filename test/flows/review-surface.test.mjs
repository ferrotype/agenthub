// The code behind a review: file excerpts and the diff of a role's working tree, never outside it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startHub, makeRepo } from '../helpers.mjs';
import { reviewContext } from '../../server/flows/evidence/review-context.mjs';
import { workingDiff } from '../../server/integrations/git.mjs';

test('code excerpts and the working-tree diff of the implementer, scoped to its tree', async () => {
  const H = await startHub();
  try {
    const repo = makeRepo(path.join(H.tmp, 'surface-repo'));
    fs.writeFileSync(path.join(repo, 'src.js'), Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
    fs.appendFileSync(path.join(repo, 'README.md'), 'a changed line\n');
    const I = 'rs-i', R = 'rs-r';
    await H.hook('claude', I, 'SessionStart', { source: 'startup', cwd: repo }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T' } })).body;
    const ex = await H.api(`/api/runs/${run.id}/code?path=src.js&from=10&to=12&context=2`);
    assert.equal(ex.status, 200, JSON.stringify(ex.body));
    assert.equal(ex.body.role, 'implementer'); assert.equal(ex.body.start, 8); assert.equal(ex.body.end, 14); assert.equal(ex.body.total, 31);
    assert.deepEqual(ex.body.lines.filter((l) => l.hit).map((l) => l.text), ['line 10', 'line 11', 'line 12']);
    assert.equal((await H.api(`/api/runs/${run.id}/code?path=../../etc/passwd`)).status, 400, 'outside the tree');
    assert.equal((await H.api(`/api/runs/${run.id}/code?path=/etc/passwd`)).status, 400, 'absolute paths refused');
    assert.equal((await H.api(`/api/runs/${run.id}/code?path=nope.js`)).status, 404);
    assert.equal((await H.api(`/api/runs/${run.id}/code?path=src.js&role=reviewer`)).status, 404, 'the reviewer has no tree in this test');
    const d = await H.api(`/api/runs/${run.id}/diff`);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal(d.body.branch, 'main'); assert.match(d.body.diff, /\+a changed line/); assert.match(d.body.stat, /README\.md/); assert.equal(d.body.truncated, false);
    assert.deepEqual(d.body.files, ['README.md']); assert.deepEqual(d.body.untracked, ['src.js']);
    const file = (await H.api(`/api/runs/${run.id}/diff?path=README.md`)).body;
    assert.equal(file.path, 'README.md'); assert.match(file.diff, /a changed line/); assert.deepEqual(file.untracked, []);
    const untracked = (await H.api(`/api/runs/${run.id}/diff?path=src.js`)).body;
    assert.equal(untracked.diff, ''); assert.deepEqual(untracked.untracked, ['src.js']);
    const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    for (const name of ['literal[1].txt', 'literal1.txt', 'deleted.txt']) fs.writeFileSync(path.join(repo, name), 'before\n');
    git(['add', '.']); git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'diff fixtures']);
    fs.appendFileSync(path.join(repo, 'literal[1].txt'), 'EXACT FILE\n'); fs.appendFileSync(path.join(repo, 'literal1.txt'), 'OTHER FILE\n');
    const literal = (await H.api(`/api/runs/${run.id}/diff?path=${encodeURIComponent('literal[1].txt')}`)).body;
    assert.match(literal.diff, /EXACT FILE/); assert.doesNotMatch(literal.diff, /OTHER FILE/); assert.deepEqual(literal.files, ['literal[1].txt']);
    fs.unlinkSync(path.join(repo, 'deleted.txt'));
    assert.match((await H.api(`/api/runs/${run.id}/diff?path=deleted.txt`)).body.diff, /deleted file mode/);
  } finally { await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); }
});

test('review context: subdirectory scope, separate roles, validation, bounded large output and honest errors', async () => {
  const H = await startHub();
  try {
    const repo = makeRepo(path.join(H.tmp, 'scope-repo')), work = path.join(repo, 'work');
    fs.mkdirSync(work); const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    fs.writeFileSync(path.join(work, 'code.js'), 'first\nsecond\nthird\n');
    git(['add', '.']); git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'code']);
    fs.appendFileSync(path.join(repo, 'README.md'), 'PARENT-SECRET\n');
    fs.appendFileSync(path.join(work, 'code.js'), 'staged\n'); git(['add', '.']);
    fs.appendFileSync(path.join(work, 'code.js'), 'unstaged\n');
    fs.writeFileSync(path.join(repo, 'outside.txt'), 'OUTSIDE\n');
    fs.writeFileSync(path.join(work, 'new.txt'), 'NEW\n');
    fs.symlinkSync('../outside.txt', path.join(work, 'escape'));
    await H.hook('claude', 'sc-i', 'SessionStart', { cwd: work });
    await H.hook('codex', 'sc-r', 'SessionStart', { cwd: H.tmp });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:sc-i', reviewer: 'codex:sc-r' }, params: { task: 'Scope review' } })).body;
    const url = `/api/runs/${run.id}`;
    const diff = (await H.api(`${url}/diff`)).body;
    // The hub reads the role's real directory: on macOS the temp dir is /var/folders/… → /private/var/folders/….
    const realWork = fs.realpathSync(work);
    assert.equal(diff.cwd, realWork); assert.equal(diff.sessionId, 'claude:sc-i');
    // Either spelling of the recorded workspace identifies it; a sibling with the same prefix does not.
    for (const cwd of [work, realWork]) assert.equal((await H.api(`${url}/diff?cwd=${encodeURIComponent(cwd)}`)).status, 200, cwd);
    assert.equal((await H.api(`${url}/diff?cwd=${encodeURIComponent(`${work}-sibling`)}`)).body.code, 'workspace_changed');
    assert.match(diff.diff, /\+staged/); assert.match(diff.diff, /\+unstaged/);
    assert.doesNotMatch(JSON.stringify(diff), /PARENT-SECRET|README|outside.txt|work\/code.js/);
    assert.deepEqual(diff.files, ['code.js']); assert.ok(diff.untracked.includes('new.txt'));
    const source = (await H.api(`${url}/code?path=code.js&from=2&to=2&context=0`)).body;
    assert.deepEqual(source.lines, [{ n: 2, text: 'second', hit: true }]); assert.equal(source.branch, 'main');
    for (const query of ['from=0', 'from=-1', 'from=2&to=1', 'from=1.5', 'from=foo', 'context=61', 'context=']) {
      const r = await H.api(`${url}/code?path=code.js&${query}`); assert.equal(r.status, 400, query); assert.equal(r.body.code, 'invalid_range');
    }
    for (const [suffix, status, code] of [
      ['/code?path=escape', 400, 'outside_workspace'], ['/code?path=sub/../code.js', 400, 'invalid_path'],
      ['/code?path=code.js&from=100', 416, 'range_outside_file'], ['/code?path=missing', 404, 'missing_file'],
      ['/diff?role=invalid', 400, 'invalid_role'], ['/diff?role=', 400, 'invalid_role'],
      ['/diff?sessionId=codex:sc-r', 409, 'workspace_changed'], ['/diff?cwd=/wrong', 409, 'workspace_changed'],
      ['/diff?path=escape', 400, 'outside_workspace'], ['/diff?path=../README.md', 400, 'invalid_path'],
      ['/diff?path=/etc/passwd', 400, 'invalid_path'], ['/diff?path=', 400, 'invalid_path'],
    ]) { const r = await H.api(url + suffix); assert.equal(r.status, status, suffix); assert.equal(r.body.code, code); }
    assert.equal((await H.api(`${url}/diff?role=reviewer`)).body.repo, false);
    // A FIFO with no writer must be rejected, never block open/read. Abort bounds a regression;
    // the disposable hub is killed by finally even if an old implementation blocks its worker.
    execFileSync('mkfifo', [path.join(work, 'pipe')]);
    const fifo = await fetch(`${H.base}${url}/code?path=pipe`, { signal: AbortSignal.timeout(2000) });
    assert.equal(fifo.status, 400); assert.equal((await fifo.json()).code, 'not_file');
    fs.unlinkSync(path.join(work, 'pipe'));
    fs.writeFileSync(path.join(work, 'binary'), Buffer.from([0, 1, 2]));
    assert.equal((await H.api(`${url}/code?path=binary`)).body.code, 'binary_file');
    fs.writeFileSync(path.join(work, 'big.js'), 'x\n'.repeat(3_000_000));
    assert.equal((await H.api(`${url}/code?path=big.js`)).body.code, 'too_large');
    git(['add', 'work/big.js']);
    const large = (await H.api(`${url}/diff`)).body;
    assert.equal(large.truncated, true); assert.ok(large.diff.length > 100_000); assert.ok(Buffer.byteLength(large.diff) <= 200_000);
    const focused = (await H.api(`${url}/diff?path=code.js`)).body;
    assert.equal(focused.truncated, false); assert.deepEqual(focused.files, ['code.js']); assert.match(focused.diff, /staged/);
    fs.writeFileSync(path.join(work, 'many.js'), 'row\n'.repeat(1000));
    const many = (await H.api(`${url}/code?path=many.js&from=1&to=900`)).body;
    assert.equal(many.lines.length, 240); assert.equal(many.truncated, true);
    fs.writeFileSync(path.join(work, 'long.js'), 'x'.repeat(150_000));
    const long = (await H.api(`${url}/code?path=long.js`)).body;
    assert.equal(long.lines[0].text.length, 100_000); assert.equal(long.truncated, true);
    // Git errors must not look like clean workspaces, even if one of the parallel commands succeeds.
    const validIndex = fs.readFileSync(path.join(repo, '.git', 'index'));
    fs.writeFileSync(path.join(repo, '.git', 'index'), 'corrupt');
    const broken = await H.api(`${url}/diff`); assert.equal(broken.status, 500); assert.match(broken.body.error, /index/);
    fs.renameSync(work, work + '-gone');
    assert.equal((await H.api(`${url}/diff`)).body.code, 'workspace_gone');
    const noWorkspace = await reviewContext({ flows: { cwdOfSession: () => '' } }, { flow: { roles: { implementer: {} } } }, 'diff', new URLSearchParams());
    assert.equal(noWorkspace.body.code, 'no_workspace');
    // An unborn repository still shows staged content plus its unstaged edits.
    const unborn = path.join(H.tmp, 'unborn'); fs.mkdirSync(unborn);
    execFileSync('git', ['init', '-q', '-b', 'new'], { cwd: unborn });
    fs.writeFileSync(path.join(unborn, 'new.js'), 'staged line\n');
    execFileSync('git', ['add', 'new.js'], { cwd: unborn });
    fs.appendFileSync(path.join(unborn, 'new.js'), 'unstaged line\n');
    const initial = await workingDiff(unborn);
    assert.equal(initial.base, 'unborn'); assert.equal(initial.branch, 'new'); assert.deepEqual(initial.files, ['new.js']);
    assert.match(initial.diff, /\+staged line/); assert.match(initial.diff, /\+unstaged line/);
    fs.writeFileSync(path.join(unborn, 'intent.txt'), 'unstaged intent-to-add content\n');
    execFileSync('git', ['add', '-N', 'intent.txt'], { cwd: unborn });
    const cachedNames = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: unborn, encoding: 'utf8' });
    assert.doesNotMatch(cachedNames, /intent.txt/, 'fixture really has an unstaged-only tracked entry');
    const withIntent = await workingDiff(unborn);
    assert.deepEqual(withIntent.files.toSorted(), ['intent.txt', 'new.js']);
    assert.equal(withIntent.files.filter((f) => f === 'new.js').length, 1, 'staged + unstaged file listed once');
    assert.equal(withIntent.filesTruncated, false);
    assert.match(withIntent.diff, /unstaged intent-to-add content/);
    // Each UTF-8 patch fits the bound, but their combination does not. The cut must neither
    // exceed the byte budget nor introduce a replacement character from a partial code point.
    fs.writeFileSync(path.join(unborn, 'new.js'), 'é🙂\n'.repeat(8000));
    execFileSync('git', ['add', 'new.js'], { cwd: unborn });
    fs.appendFileSync(path.join(unborn, 'new.js'), '漢🦊\n'.repeat(16000));
    const staged = execFileSync('git', ['diff', '--cached'], { cwd: unborn });
    const unstaged = execFileSync('git', ['diff'], { cwd: unborn });
    assert.ok(staged.length < 200_000 && unstaged.length < 200_000 && staged.length + unstaged.length > 200_000);
    const unicode = await workingDiff(unborn);
    assert.equal(unicode.truncated, true); assert.ok(Buffer.byteLength(unicode.diff) <= 200_000);
    assert.match(unicode.diff, /é🙂/); assert.match(unicode.diff, /漢🦊/);
    assert.ok(!unicode.diff.includes('\ufffd'), 'no partial UTF-8 character at either boundary');
    fs.writeFileSync(path.join(repo, '.git', 'index'), validIndex);
    fs.renameSync(work + '-gone', work);
    // Before a Git handoff, live reads follow the selected project directory.
    // After it, review paths and diffs use the recorded whole checkout.
    git(['switch', '-c', run.gitPlan.branch]);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--only', '-qm', 'Commit reviewed source', '--', 'work/code.js']);
    await H.hook('claude', 'sc-i', 'UserPromptSubmit', { cwd: work, prompt: 'implement in subdirectory' });
    await H.hook('claude', 'sc-i', 'Stop', { cwd: work, last_assistant_message: 'Implementation ready\n```git-handoff\n' + JSON.stringify({ cwd: work, branch: run.gitPlan.branch, base: run.gitPlan.base, commit: git(['rev-parse','HEAD']).toString().trim() }) + '\n```' });
    await H.until((s) => s.runs.find((r) => r.id === run.id)?.step === 'review' && s.sessions.find((s) => s.id === 'codex:sc-r')?.pendingCount > 0);
    const delivered = await H.hook('codex', 'sc-r', 'UserPromptSubmit', { prompt: 'review subdirectory' });
    const prompt = delivered.body.hookSpecificOutput?.additionalContext || '';
    assert.ok(prompt.includes(`Checkout: ${fs.realpathSync(repo)}`));
    assert.ok(prompt.includes(`Project directory: ${realWork}`));
    assert.match(prompt, /Finding paths are relative to this checkout/);
    assert.match(prompt, /workspace directory named in the review prompt/);
    assert.doesNotMatch(prompt, /repo-relative path/);
    const recorded = (await H.api(`${url}/review-files`)).body;
    assert.equal(recorded.cwd, fs.realpathSync(repo));
    assert.ok(recorded.files.some(f => f.path === 'work/code.js'));
  } finally { await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); }
});
