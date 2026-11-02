import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeRepo } from '../helpers.mjs';
import { gitReviewContext } from '../../server/flows/evidence/git-context.mjs';
import { parseNameStatusZ, resolveCommit } from '../../server/integrations/git.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-context-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = makeRepo(path.join(root, 'repo')), baseCommit = git(cwd, 'rev-parse', 'HEAD');
  for (const [name, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true }); fs.writeFileSync(path.join(cwd, name), content); }
  git(cwd, 'add', '.'); git(cwd, '-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-qm', 'Feature');
  const handoff = { cwd, repository: cwd, branch: 'main', base: baseCommit, baseCommit, commit: git(cwd, 'rev-parse', 'HEAD') };
  const hub = { flows: { execution(runId, id) { if (id !== 'review') throw Object.assign(new Error('Unknown execution'), { status: 404, code: 'unknown_execution' }); return { effects: { git: handoff } }; } } };
  const run = { id: 'run', git: handoff };
  const read = (kind, params = {}) => gitReviewContext(hub, run, kind, new URLSearchParams({ execution: 'review', ...params }));
  return { root, cwd, handoff, hub, run, read };
}

test('Git reader defaults to useful context and pages text and patches without a phantom trailing line', async t => {
  const f = fixture(t, { 'README.md': Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n', 'empty.txt': '' });
  let r = await f.read('source', { path: 'README.md', from: '10' });
  assert.equal(r.status, 200); assert.equal(r.body.total, 30);
  assert.equal(r.body.start, 2); assert.equal(r.body.end, 18); assert.equal(r.body.lines.find(l => l.hit).n, 10);
  r = await f.read('source', { path: 'README.md', from: '30', to: '30', context: '0' });
  assert.deepEqual(r.body.lines.map(l => l.text), ['line 30']); assert.equal(r.body.hasMore, false); assert.equal(r.body.truncated, false);
  assert.equal((await f.read('source', { path: 'README.md', from: '31' })).status, 416);
  assert.equal((await f.read('source', { path: 'README.md', context: '61' })).status, 400);
  r = await f.read('source', { path: 'empty.txt' }); assert.equal(r.body.total, 0); assert.deepEqual(r.body.lines, []);
  r = await f.read('diff', { path: 'README.md', limit: '1000' });
  assert.notEqual(r.body.lines.at(-1).text, ''); assert.equal(r.body.hasMore, false);
  const last = await f.read('diff', { path: 'README.md', from: String(r.body.total), limit: '1' });
  assert.equal(last.body.lines.length, 1); assert.equal(last.body.hasMore, false);
  assert.equal((await f.read('diff', { path: 'README.md', from: String(r.body.total + 1) })).status, 416);
});

test('Git reader reports both clipped bytes within a line and clipped line counts', async t => {
  const f = fixture(t, { 'long.txt': '😀'.repeat(30_000) + '\n', 'many.txt': 'line\n'.repeat(300) });
  let r = await f.read('source', { path: 'long.txt', from: '1', to: '1', context: '0' });
  assert.equal(r.status, 200); assert.equal(r.body.lines.length, 1); assert.equal(r.body.total, 1);
  assert.equal(r.body.truncated, true); assert.equal(r.body.truncatedBytes, true); assert.equal(r.body.truncatedLines, false);
  assert.equal(Buffer.byteLength(r.body.lines[0].text), 100_000); assert.equal(r.body.lines[0].text.includes('\uFFFD'), false);
  r = await f.read('source', { path: 'many.txt', from: '1', to: '300', context: '0' });
  assert.equal(r.body.lines.length, 240); assert.equal(r.body.truncated, true); assert.equal(r.body.truncatedLines, true); assert.equal(r.body.truncatedBytes, false);
});

test('Git reader reuses rename detection by checkout/base/head and never scopes old subdirectory handoffs', async t => {
  const f = fixture(t, { 'README.md': 'changed root\n', 'pkg/app.txt': 'project\n' });
  const trace = path.join(f.root, 'git-trace'); const previous = process.env.GIT_TRACE; process.env.GIT_TRACE = trace;
  t.after(() => { if (previous === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = previous; });
  f.handoff.cwd = path.join(f.cwd, 'pkg');
  const files = await f.read('files'); assert.deepEqual(files.body.files.map(f => f.path), ['README.md', 'pkg/app.txt']);
  assert.equal((await f.read('source', { path: 'README.md' })).body.lines[0].text, 'changed root');
  await f.read('source', { path: 'pkg/app.txt' }); await f.read('diff', { path: 'README.md' }); await f.read('files');
  const log = fs.readFileSync(trace, 'utf8');
  assert.equal(log.split('\n').filter(l => /built-in: git diff --name-status/.test(l)).length, 1);
  assert.equal(log.split('\n').filter(l => /built-in: git diff --numstat/.test(l)).length, 1);
});

test('Git reader distinguishes missing history, missing file, missing execution, timeouts and Git failures', async t => {
  const f = fixture(t, { 'README.md': 'recorded\n' });
  let r = await f.read('source', { path: 'absent.txt' }); assert.equal(r.status, 404); assert.equal(r.body.code, 'missing_file');
  r = await f.read('files', { execution: 'absent' }); assert.equal(r.status, 404); assert.equal(r.body.code, 'unknown_execution');
  const noHistory = { flows: { execution: () => ({ effects: {} }) } };
  r = await gitReviewContext(noHistory, f.run, 'files', new URLSearchParams({ execution: 'review' }));
  assert.equal(r.status, 404); assert.equal(r.body.code, 'source_unavailable');
  for (const [code, status] of [['git_timeout', 504], ['git_failed', 500]]) {
    const broken = { flows: { execution() { throw Object.assign(new Error('Git inspection failed'), { code }); } } };
    r = await gitReviewContext(broken, f.run, 'files', new URLSearchParams({ execution: 'review' }));
    assert.equal(r.status, status); assert.equal(r.body.code, code);
  }
  f.handoff.cwd = path.join(f.root, 'gone'); r = await f.read('files');
  assert.equal(r.status, 404); assert.equal(r.body.code, 'source_unavailable');
  const missing = await resolveCommit(f.cwd, 'not-a-ref', { strict: true }); assert.equal(missing, null);
  await assert.rejects(resolveCommit(path.join(f.root, 'gone'), 'HEAD', { strict: true }), /ENOENT/);
});

test('Git reader exposes recovered refs only as explicitly labeled historical commit context', async t => {
  const f = fixture(t, { 'README.md': 'committed context\n' });
  const legacyGit = { ...f.handoff, sourceKind: 'legacy-commit-context', exactReviewedSource: false, sourceNote: 'Copied workspace source may include uncommitted changes.' };
  f.hub.flows.execution = () => ({ effects: { legacyGit } });
  const r = await f.read('source', { path: 'README.md' });
  assert.equal(r.status, 200); assert.equal(r.body.exactReviewedSource, false); assert.equal(r.body.sourceKind, 'legacy-commit-context');
});

test('bounded Git name-status parsing discards an incomplete filename', () => {
  assert.deepEqual(parseNameStatusZ(Buffer.from('M\0complete.txt\0A\0partial')), [{ status: 'M', score: null, path: 'complete.txt', oldPath: null }]);
  assert.deepEqual(parseNameStatusZ(Buffer.from('R100\0old.txt\0new.txt')), []);
});
