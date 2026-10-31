// Review evidence (docs/api.md: Review evidence): workspace baselines in every mode, immutable snapshots of the
// changes a reviewer is given (every kind of change, what is left out and why, limits), their reads, the check at
// review completion (files changed during review → Accept with an optional note, or a re-review; an unreadable
// workspace → "could not check"), restart at the gate, and the reviewer's reads through the MCP bridge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { startHub, makeRepo, sleep } from '../helpers.mjs';
import { globToRegExp, patchLines, excerpt, DEFAULT_EXCLUDES } from '../../server/flows/evidence/snapshots.mjs';
import { BlobStore, sha256 } from '../../server/flows/evidence/blobs.mjs';
import { parseStatusZ, parseNameStatusZ } from '../../server/integrations/git.mjs';
import { HubClient, callTool, TOOLS } from '../../mcp/agenthub-mcp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'pipe' }).toString().trim();
const write = (dir, rel, content) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), content); };
const runOf = (st, id) => st.runs.find((x) => x.id === id);
const pendingCount = (st, sid) => st.sessions.find((x) => x.id === sid)?.pendingCount || 0;
/** The step is entered and its role holds the prompt (the snapshot is taken before the prompt goes out). */
const reach = async (H, runId, step, sid, ms = 20000) => {
  const st = await H.until((s) => runOf(s, runId)?.step === step && pendingCount(s, sid) > 0, ms); assert.equal(runOf(st, runId)?.step, step, `reached ${step}`); assert.ok(pendingCount(st, sid) > 0, `${sid} holds the ${step} prompt`);
  // An older prompt may still be queued: wait until the step's own evidence is recorded (its capture finishes before its prompt goes out).
  const t0 = Date.now(); let R;
  do { R = (await H.api(`/api/runs/${runId}`)).body; if (!R.flow.steps.find((x) => x.id === step)?.evidence || R.execution?.evidence || R.step !== step) return R; await sleep(50); } while (Date.now() - t0 < ms);
  return R;
};
const paused = async (H, runId, ms = 20000) => { const st = await H.until((s) => runOf(s, runId)?.status === 'paused', ms); assert.equal(runOf(st, runId)?.status, 'paused', 'paused'); return (await H.api(`/api/runs/${runId}`)).body; };
const complete = (H, runId, xid, body) => H.api(`/api/runs/${runId}/executions/${xid}/complete`, body);
const executions = async (H, runId) => (await H.api(`/api/runs/${runId}/executions`)).body.items;
const lastPrompt = async (H, sid, re) => { const s = (await H.api(`/api/sessions/${sid}`)).body; return [...(s.outbox || []).map((it) => it.text), ...(s.messages || []).map((m) => m.text)].reverse().find((t) => re.test(String(t))) || ''; };
/** Remove a test folder even while a straggling child (a real `codex` helper) is still writing into it. */
const rmrf = (p) => { for (let i = 0; ; i += 1) { try { fs.rmSync(p, { recursive: true, force: true }); return; } catch (err) { if (i >= 10) throw err; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); } } };
const killHard = (H) => new Promise((resolve) => { if (H.child.exitCode !== null) return resolve(); H.child.once('exit', resolve); H.child.kill('SIGKILL'); });

/** A two-role flow whose review step takes the worker's workspace as evidence (a step-level exclusion too). */
const FLOW = { id: 'evidence-flow', name: 'Evidence', roles: { w: { label: 'Worker' }, r: { label: 'Reviewer' } }, params: {}, checks: {}, steps: [
  { id: 'work', role: 'w', prompt: 'work', next: 'review' },
  { id: 'review', role: 'r', prompt: 'review {{snapshot.id}} ({{snapshot.summary}})', evidence: { role: 'w', exclude: ['*.generated'] }, maxVisits: 3, onExhausted: 'stuck', route: { verdict: [{ pattern: '^APPROVED', to: 'done' }], default: 'work' } },
  { id: 'done', role: 'w', terminal: true }, { id: 'stuck', role: 'w', terminal: true, outcome: 'failed' },
] };

test('units: globs, patch counts, excerpts, status parsing and the blob store', () => {
  assert.ok(globToRegExp('**/.env').test('.env') && globToRegExp('**/.env').test('a/b/.env') && !globToRegExp('**/.env').test('a/.envx'));
  assert.ok(globToRegExp('*.generated').test('out.generated') && !globToRegExp('*.generated').test('a/out.generated'));
  assert.ok(globToRegExp('**/node_modules/**').test('node_modules/x/y.js') && globToRegExp('**/node_modules/**').test('a/node_modules/x'));
  assert.ok(globToRegExp('src/*.js').test('src/a.js') && !globToRegExp('src/*.js').test('src/x/a.js') && !globToRegExp('a.b').test('axb'));
  assert.ok(DEFAULT_EXCLUDES.some((r) => r.pattern === '**/*.pem' && r.reason === 'credential'));
  assert.deepEqual(patchLines('--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-old\n+new\n+more\n'), { added: 2, removed: 1, total: 6 });
  const ex = excerpt('l1\nl2\nl3\nl4\n', { from: 2, to: 3, context: 1 });
  assert.deepEqual(ex.lines.map((l) => [l.n, l.text, l.hit]), [[1, 'l1', false], [2, 'l2', true], [3, 'l3', true], [4, 'l4', false]]); assert.equal(ex.total, 5); assert.equal(ex.truncated, false);
  assert.equal(excerpt('a\nb', { from: 5 }).error.body.code, 'range_outside_file');
  assert.deepEqual(parseStatusZ(Buffer.from(' M pkg/a.txt\0?? pkg/new x.txt\0A  other/z.txt\0'), 'pkg/'), [{ xy: ' M', path: 'a.txt', oldPath: null, outside: false }, { xy: '??', path: 'new x.txt', oldPath: null, outside: false }, { xy: 'A ', path: 'other/z.txt', oldPath: null, outside: true }]);
  assert.deepEqual(parseNameStatusZ(Buffer.from('M\0a.txt\0R100\0old.txt\0new.txt\0D\0gone.txt\0')), [{ status: 'M', score: null, path: 'a.txt', oldPath: null }, { status: 'R', score: 100, oldPath: 'old.txt', path: 'new.txt' }, { status: 'D', score: null, path: 'gone.txt', oldPath: null }]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-blobs-'));
  try {
    const store = new BlobStore(path.join(dir, 'blobs'));
    const buf = Buffer.from('hello ünïcode 🚀');
    const r1 = store.put(buf); assert.equal(r1.hash, sha256(buf)); assert.equal(r1.stored, true);
    assert.equal(store.put(buf).stored, false, 'content-addressed: stored once');
    assert.equal(store.get(r1.hash).toString(), buf.toString()); assert.equal(store.get('0'.repeat(64)), null); assert.equal(store.get('../x'), null);
    assert.deepEqual(store.usage(), { count: 1, bytes: buf.length });
    fs.writeFileSync(store.file(r1.hash), 'tampered');
    assert.throws(() => store.get(r1.hash), /corrupt/, 'a blob that no longer hashes to its name is reported');
    fs.mkdirSync(store.tmp, { recursive: true }); fs.writeFileSync(path.join(store.tmp, 'leftover'), 'x');
    const old = Date.now() - 48 * 3600_000; fs.utimesSync(path.join(store.tmp, 'leftover'), old / 1000, old / 1000); fs.utimesSync(store.file(r1.hash), old / 1000, old / 1000);
    assert.deepEqual(store.sweep({ referenced: (h) => h === r1.hash }), { tmp: 1, blobs: 0, bytes: 0 }, 'a referenced blob stays; the temporary file goes');
    assert.equal(store.sweep({ referenced: () => false }).blobs, 1, 'an unreferenced old blob goes'); assert.equal(store.list().length, 0);
    assert.equal(store.sweep({ referenced: () => false }).blobs, 0);
    const fresh = store.put(Buffer.from('fresh')); assert.equal(store.sweep({ referenced: () => false }).blobs, 0, 'a young unreferenced blob is within its grace period'); assert.ok(store.has(fresh.hash));
  } finally { rmrf(dir); }
});

test('baselines: HEAD at start with pre-existing changes kept apart, the empty tree on an unborn branch, a file manifest outside Git, an explicit base resolved once (an unknown one is an error, never substituted)', async () => {
  const H = await startHub();
  try {
    assert.equal((await H.api(`/api/flows/${FLOW.id}`, FLOW, 'PUT')).status, 200);
    const start = async (name, cwd, workspace = undefined) => {
      await H.hook('claude', `b-${name}-w`, 'SessionStart', { cwd }); await H.hook('codex', `b-${name}-r`, 'SessionStart');
      const r = await H.api('/api/runs', { flowId: FLOW.id, bindings: { w: `claude:b-${name}-w`, r: `codex:b-${name}-r` }, ...(workspace ? { workspace } : {}) });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const run = (await H.api(`/api/runs/${r.body.id}`)).body;
      const ws = Object.values(run.workspaces); assert.equal(ws.length, 1, 'one workspace: the worker\'s, recorded with its first instruction');
      assert.deepEqual(ws[0].members, [{ role: 'w', sessionId: `claude:b-${name}-w`, from: ws[0].members[0].from, to: null }]);
      return { run, ws: ws[0] };
    };
    // a Git checkout with uncommitted changes when the run starts
    const dirty = makeRepo(path.join(H.tmp, 'dirty')); write(dirty, 'pre.txt', 'before\n'); git(dirty, 'add', '-A'); git(dirty, 'commit', '-qm', 'pre'); write(dirty, 'pre.txt', 'changed before the run\n'); write(dirty, 'stray.txt', 'untracked before the run\n');
    const head = git(dirty, 'rev-parse', 'HEAD');
    let { run, ws } = await start('dirty', dirty);
    assert.equal(ws.kind, 'git'); assert.deepEqual({ ...ws.base, at: 0 }, { kind: 'commit', commit: head, ref: 'main', source: 'head-at-start', at: 0 }); assert.equal(ws.error, null);
    assert.equal(ws.path, fs.realpathSync(dirty)); assert.equal(ws.repo.prefix, ''); assert.equal(ws.head.branch, 'main');
    assert.deepEqual(ws.initial, { dirty: 2, entries: [{ xy: ' M', path: 'pre.txt' }, { xy: '??', path: 'stray.txt' }], truncated: false }, 'pre-existing changes are recorded apart');
    assert.match(run.history.find((h) => h.event === 'baseline').note, /base \w{8} \(main, head-at-start\); 2 pre-existing change\(s\) recorded apart/);
    assert.equal((await H.api(`/api/runs/${run.id}/snapshots`)).body.workspaces[ws.id].path, ws.path);
    // the worker's turn: the pre-existing change is still listed in the snapshot, flagged as pre-existing
    await H.hook('claude', 'b-dirty-w', 'UserPromptSubmit', { prompt: 'go', cwd: dirty }); write(dirty, 'mine.txt', 'the run\'s own change\n');
    await H.hook('claude', 'b-dirty-w', 'Stop', { last_assistant_message: 'done', cwd: dirty });
    run = await reach(H, run.id, 'review', 'codex:b-dirty-r');
    const snap = (await H.api(`/api/snapshots/${run.execution.evidence.snapshotId}`)).body;
    assert.deepEqual(snap.files.map((f) => [f.path, f.status, f.preexisting]), [['mine.txt', 'added', false], ['pre.txt', 'modified', true], ['stray.txt', 'added', true]]);
    await H.api(`/api/runs/${run.id}/stop`, {});
    assert.ok((await H.api(`/api/runs/${run.id}`)).body.workspaces[ws.id].members.every((m) => m.to), 'memberships close with the run');
    // an unborn branch: the empty tree is the base
    const unborn = path.join(H.tmp, 'unborn'); fs.mkdirSync(unborn); git(unborn, 'init', '-q', '-b', 'main', '.'); write(unborn, 'f.txt', 'x\n'); git(unborn, 'add', 'f.txt');
    ({ run, ws } = await start('unborn', unborn));
    assert.equal(ws.base.kind, 'empty-tree'); assert.equal(ws.base.commit, git(unborn, 'hash-object', '-t', 'tree', '/dev/null')); assert.equal(ws.head.commit, null); assert.deepEqual(ws.initial.entries, [{ xy: 'A ', path: 'f.txt' }]);
    await H.hook('claude', 'b-unborn-w', 'UserPromptSubmit', { prompt: 'go', cwd: unborn }); write(unborn, 'g.txt', 'y\n');
    await H.hook('claude', 'b-unborn-w', 'Stop', { last_assistant_message: 'done', cwd: unborn });
    run = await reach(H, run.id, 'review', 'codex:b-unborn-r');
    let s = (await H.api(`/api/snapshots/${run.execution.evidence.snapshotId}`)).body;
    assert.equal(s.state, 'complete'); assert.deepEqual(s.files.map((f) => [f.path, f.status, f.staged, f.untracked, f.before]), [['f.txt', 'added', true, false, null], ['g.txt', 'added', false, true, null]]);
    await H.api(`/api/runs/${run.id}/stop`, {});
    // not a Git repository: a hashed file manifest is the base; there is no "before" content and no committed view
    const plain = path.join(H.tmp, 'plain'); fs.mkdirSync(path.join(plain, 'sub'), { recursive: true }); write(plain, 'keep.txt', 'keep\n'); write(plain, 'sub/edit.txt', 'v1\n'); write(plain, 'gone.txt', 'bye\n');
    ({ run, ws } = await start('plain', plain));
    assert.equal(ws.kind, 'files'); assert.equal(ws.base.kind, 'file-manifest'); assert.equal(ws.base.manifest.files, 3); assert.equal(ws.repo, null); assert.equal(ws.error, null);
    await H.hook('claude', 'b-plain-w', 'UserPromptSubmit', { prompt: 'go', cwd: plain }); write(plain, 'sub/edit.txt', 'v2\n'); write(plain, 'new.txt', 'new\n'); fs.rmSync(path.join(plain, 'gone.txt'));
    await H.hook('claude', 'b-plain-w', 'Stop', { last_assistant_message: 'done', cwd: plain });
    run = await reach(H, run.id, 'review', 'codex:b-plain-r');
    s = (await H.api(`/api/snapshots/${run.execution.evidence.snapshotId}`)).body;
    assert.equal(s.kind, 'files'); assert.equal(s.state, 'complete');
    assert.deepEqual(s.files.map((f) => [f.path, f.status, f.after?.hash ? 'after' : null, f.before?.omitted ? 'before-omitted' : f.before, f.patch]), [['gone.txt', 'deleted', null, 'before-omitted', null], ['new.txt', 'added', 'after', null, null], ['sub/edit.txt', 'modified', 'after', 'before-omitted', null]]);
    const src = (await H.api(`/api/snapshots/${s.id}/source?path=sub/edit.txt`)).body; assert.equal(src.lines[0].text, 'v2');
    assert.equal((await H.api(`/api/snapshots/${s.id}/source?path=sub/edit.txt&side=before`)).body.code, 'omitted');
    await H.api(`/api/runs/${run.id}/stop`, {});
    // an explicit base in folder mode, resolved once; a ref that does not exist is an error on the record, and the snapshot says it has no baseline
    const explicit = makeRepo(path.join(H.tmp, 'explicit')); const first = git(explicit, 'rev-parse', 'HEAD'); write(explicit, 'later.txt', 'committed before the run, after the base\n'); git(explicit, 'add', '-A'); git(explicit, 'commit', '-qm', 'later');
    ({ run, ws } = await start('explicit', explicit, { mode: 'folder', base: 'main~1' }));
    assert.deepEqual({ ...ws.base, at: 0 }, { kind: 'commit', commit: first, ref: 'main~1', source: 'explicit', at: 0 });
    await H.hook('claude', 'b-explicit-w', 'UserPromptSubmit', { prompt: 'go', cwd: explicit }); await H.hook('claude', 'b-explicit-w', 'Stop', { last_assistant_message: 'done', cwd: explicit });
    run = await reach(H, run.id, 'review', 'codex:b-explicit-r');
    s = (await H.api(`/api/snapshots/${run.execution.evidence.snapshotId}`)).body;
    assert.deepEqual(s.files.map((f) => [f.path, f.status, f.committed]), [['later.txt', 'added', true]], 'what was committed since the explicit base counts');
    await H.api(`/api/runs/${run.id}/stop`, {});
    assert.equal((await H.api('/api/runs', { flowId: FLOW.id, bindings: { w: 'claude:b-explicit-w', r: 'codex:b-explicit-r' }, workspace: { mode: 'folder', base: '-rf' } })).status, 400);
    ({ run, ws } = await start('nobase', explicit, { mode: 'folder', base: 'no-such-ref' }));
    assert.equal(ws.base.kind, 'unknown'); assert.equal(ws.base.source, 'explicit'); assert.match(ws.error, /base no-such-ref does not name a commit/);
    await H.hook('claude', 'b-nobase-w', 'UserPromptSubmit', { prompt: 'go', cwd: explicit }); write(explicit, 'x.txt', 'x\n'); await H.hook('claude', 'b-nobase-w', 'Stop', { last_assistant_message: 'done', cwd: explicit });
    run = await reach(H, run.id, 'review', 'codex:b-nobase-r');
    s = (await H.api(`/api/snapshots/${run.execution.evidence.snapshotId}`)).body;
    assert.equal(s.state, 'incomplete'); assert.equal(s.incomplete.reason, 'no baseline'); assert.match(s.incomplete.detail, /no-such-ref/); assert.equal(s.base.kind, 'unknown'); assert.equal(s.scope.ref, git(explicit, 'rev-parse', 'HEAD'), 'measured from HEAD at capture, and labelled so');
    assert.deepEqual(s.files.map((f) => f.path), ['x.txt']);
    assert.match(await lastPrompt(H, 'codex:b-nobase-r', /^review sn/), /an unknown base; incomplete: no baseline/);
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); rmrf(H.tmp); }
});

test('snapshot: every kind of change in a repository subdirectory, with content, patches and visible omissions; reads by path, side and range; unchanged after a commit and the folder\'s removal; a matching workspace completes without a pause', async () => {
  const H = await startHub();
  try {
    assert.equal((await H.api(`/api/flows/${FLOW.id}`, FLOW, 'PUT')).status, 200);
    const repo = makeRepo(path.join(H.tmp, 'repo')); const pkg = path.join(repo, 'pkg');
    write(repo, 'pkg/a.txt', 'a\nb\nc\n'); write(repo, 'pkg/old.txt', 'move me\n'); write(repo, 'pkg/del.txt', 'delete me\n'); write(repo, 'pkg/pre.txt', 'pre\n'); write(repo, 'root.txt', 'outside the workspace\n');
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base'); const base = git(repo, 'rev-parse', 'HEAD');
    write(repo, 'pkg/pre.txt', 'dirty before the run\n');
    await H.hook('claude', 's-w', 'SessionStart', { cwd: pkg }); await H.hook('codex', 's-r', 'SessionStart');
    let run = (await H.api('/api/runs', { flowId: FLOW.id, bindings: { w: 'claude:s-w', r: 'codex:s-r' } })).body;
    const ws = Object.values((await H.api(`/api/runs/${run.id}`)).body.workspaces)[0];
    assert.equal(ws.path, fs.realpathSync(pkg)); assert.equal(ws.repo.prefix, 'pkg/'); assert.equal(ws.repo.root, fs.realpathSync(repo)); assert.equal(ws.base.commit, base);
    assert.deepEqual(ws.initial.entries, [{ xy: ' M', path: 'pre.txt' }], 'workspace-relative, scoped to the subdirectory');
    await H.hook('claude', 's-w', 'UserPromptSubmit', { prompt: 'go', cwd: pkg });
    write(repo, 'pkg/a.txt', 'a\nB\nc\nd\n'); git(repo, 'mv', 'pkg/old.txt', 'pkg/renamed.txt'); git(repo, 'rm', '-q', 'pkg/del.txt'); git(repo, 'commit', '-qam', 'work');
    write(repo, 'pkg/a.txt', 'a\nB\nc\nd\ne\n'); write(repo, 'pkg/staged.txt', 'staged\n'); git(repo, 'add', 'pkg/staged.txt');
    write(repo, 'pkg/new.txt', 'untracked\n'); fs.writeFileSync(path.join(pkg, 'bin.dat'), Buffer.from([0, 1, 2, 255])); write(repo, 'pkg/.env', 'SECRET=1\n'); write(repo, 'pkg/out.generated', 'generated\n');
    fs.symlinkSync('/etc/hosts', path.join(pkg, 'link')); write(repo, 'root.txt', 'outside, changed\n');
    await H.hook('claude', 's-w', 'Stop', { last_assistant_message: 'done', cwd: pkg });
    run = await reach(H, run.id, 'review', 'codex:s-r');
    const ev = run.execution.evidence; assert.equal(ev.state, 'complete'); assert.equal(ev.role, 'w'); assert.match(ev.snapshotId, /^sn[0-9a-f]+$/);
    assert.match(await lastPrompt(H, 'codex:s-r', /^review sn/), new RegExp(`^review ${ev.snapshotId} \\(10 changed file\\(s\\) since base ${base.slice(0, 8)} \\(head-at-start\\); complete\\)$`));
    assert.match(run.history.find((h) => h.event === 'snapshot').note, new RegExp(`^snapshot ${ev.snapshotId} of .*pkg: complete, 10 changed file\\(s\\)`));
    const snapshots = (await H.api(`/api/runs/${run.id}/snapshots`)).body; assert.deepEqual(snapshots.items.map((s) => [s.id, s.executionId, s.state, s.files]), [[ev.snapshotId, run.execution.id, 'complete', 10]]);
    const s = (await H.api(`/api/snapshots/${ev.snapshotId}`)).body;
    assert.equal(s.total, 10); assert.equal(s.hasMore, false); assert.equal(s.base.commit, base); assert.equal(s.head.commit, git(repo, 'rev-parse', 'HEAD')); assert.equal(s.passes, 1); assert.equal(s.incomplete, null);
    const by = Object.fromEntries(s.files.map((f) => [f.path, f]));
    assert.deepEqual(Object.keys(by), ['.env', 'a.txt', 'bin.dat', 'del.txt', 'link', 'new.txt', 'out.generated', 'pre.txt', 'renamed.txt', 'staged.txt'], 'root.txt is outside the workspace');
    assert.deepEqual([by['a.txt'].status, by['a.txt'].committed, by['a.txt'].staged, by['a.txt'].unstaged, by['a.txt'].lines, by['a.txt'].before.bytes, by['a.txt'].after.bytes], ['modified', true, false, true, { added: 3, removed: 1 }, 6, 10]);
    assert.deepEqual([by['renamed.txt'].status, by['renamed.txt'].oldPath, by['renamed.txt'].committed, by['renamed.txt'].before.hash === by['renamed.txt'].after.hash], ['renamed', 'old.txt', true, true]);
    assert.deepEqual([by['del.txt'].status, by['del.txt'].after, !!by['del.txt'].before.hash, by['del.txt'].lines], ['deleted', null, true, { added: 0, removed: 1 }]);
    assert.deepEqual([by['staged.txt'].status, by['staged.txt'].staged, by['staged.txt'].untracked, by['staged.txt'].before], ['added', true, false, null]);
    assert.deepEqual([by['new.txt'].status, by['new.txt'].untracked, by['new.txt'].lines], ['added', true, { added: 1, removed: 0 }]);
    assert.deepEqual([by['bin.dat'].binary, by['bin.dat'].patch, by['bin.dat'].after.hash, by['bin.dat'].omitted], [true, null, sha256(Buffer.from([0, 1, 2, 255])), null]);
    assert.deepEqual([by['.env'].omitted, by['.env'].after.bytes, typeof by['.env'].after.mtimeNs], [{ reason: 'excluded', detail: 'credential: **/.env' }, 9, 'string'], 'never read: size and time only');
    assert.deepEqual(by['out.generated'].omitted, { reason: 'excluded', detail: 'step: *.generated' });
    assert.deepEqual([by.link.omitted.reason, by.link.after], ['symlink', { symlink: '/etc/hosts' }]);
    assert.deepEqual([by['pre.txt'].preexisting, by['pre.txt'].status], [true, 'modified']);
    assert.deepEqual(s.omitted.map((o) => [o.path, o.reason]), [['.env', 'excluded'], ['link', 'symlink'], ['out.generated', 'excluded']]);
    assert.deepEqual(s.exclusions.filter((e) => e.source === 'step'), [{ pattern: '*.generated', reason: 'step', source: 'step' }]);
    assert.equal(s.totals.captured, 7); assert.equal(s.totals.added, 3 + 1 + 1 + 1, 'a.txt, new, staged, pre'); assert.equal(s.totals.removed, 1 + 1 + 1, 'a.txt, del, pre');
    // paging the file list
    const p1 = (await H.api(`/api/snapshots/${ev.snapshotId}?limit=4`)).body; assert.deepEqual([p1.files.length, p1.hasMore, p1.next], [4, true, 'del.txt']);
    const p2 = (await H.api(`/api/snapshots/${ev.snapshotId}?limit=4&after=del.txt`)).body; assert.deepEqual(p2.files.map((f) => f.path), ['link', 'new.txt', 'out.generated', 'pre.txt']);
    assert.equal((await H.api(`/api/snapshots/${ev.snapshotId}?after=nope`)).status, 400);
    // reads: source on either side, by old path, the patch, the whole diff; every refusal is explicit
    const read = async (q) => H.api(`/api/snapshots/${ev.snapshotId}/${q}`);
    let r = await read('source?path=a.txt&from=2&to=2&context=1'); assert.equal(r.status, 200); assert.deepEqual(r.body.lines.map((l) => [l.n, l.text, l.hit]), [[1, 'a', false], [2, 'B', true], [3, 'c', false]]); assert.equal(r.body.total, 6); assert.equal(r.body.side, 'after');
    r = await read('source?path=a.txt&side=before'); assert.deepEqual(r.body.lines.map((l) => l.text), ['a', 'b', 'c', '']);
    r = await read('source?path=old.txt&side=before'); assert.equal(r.status, 200); assert.equal(r.body.lines[0].text, 'move me');
    r = await read('source?path=del.txt'); assert.equal(r.status, 404); assert.equal(r.body.code, 'no_content');
    r = await read('source?path=del.txt&side=before'); assert.equal(r.body.lines[0].text, 'delete me');
    r = await read('source?path=staged.txt&side=before'); assert.equal(r.status, 404); assert.equal(r.body.code, 'no_content');
    r = await read('source?path=bin.dat'); assert.equal(r.status, 415); assert.equal(r.body.code, 'binary_file');
    r = await read('source?path=.env'); assert.equal(r.status, 422); assert.equal(r.body.code, 'omitted'); assert.equal(r.body.omitted.reason, 'excluded');
    r = await read('source?path=link'); assert.equal(r.status, 422);
    r = await read('source?path=root.txt'); assert.equal(r.status, 404); assert.equal(r.body.code, 'not_in_snapshot');
    r = await read('source?path=../root.txt'); assert.equal(r.status, 400); assert.equal(r.body.code, 'invalid_path');
    r = await read('source?path=a.txt&from=99'); assert.equal(r.status, 416);
    r = await read('source?path=a.txt&context=99'); assert.equal(r.status, 400); assert.equal(r.body.code, 'invalid_range');
    r = await read('diff?path=a.txt'); assert.equal(r.status, 200); assert.deepEqual([r.body.total, r.body.counts, r.body.lines[0].text, r.body.lines.at(-1).text], [11, { added: 3, removed: 1 }, 'diff --git a/a.txt b/a.txt', '+e']);
    r = await read('diff?path=a.txt&from=10&limit=1'); assert.deepEqual(r.body.lines, [{ n: 10, text: '+d' }]); assert.equal(r.body.hasMore, true);
    r = await read('diff?path=renamed.txt'); assert.match(r.body.lines.map((l) => l.text).join('\n'), /rename from old\.txt\nrename to renamed\.txt/);
    r = await read('diff?path=new.txt'); assert.match(r.body.lines.map((l) => l.text).join('\n'), /^diff --git a\/new\.txt b\/new\.txt[\s\S]*\+untracked$/);
    r = await read('diff?path=bin.dat'); assert.equal(r.status, 415);
    r = await read('diff'); assert.equal(r.status, 200); assert.ok(r.body.diff.includes('+++ b/a.txt') && r.body.diff.includes('--- a/del.txt') && !r.body.diff.includes('root.txt')); assert.equal(r.body.files.length, 10); assert.equal(r.body.truncated, false);
    assert.equal((await H.api('/api/snapshots/snnope')).status, 404);
    // the reviewer approves without touching anything: the evidence is verified, the run ends without a pause
    const before = JSON.stringify(s);
    await H.hook('codex', 's-r', 'UserPromptSubmit', { prompt: 'review' }); await H.hook('codex', 's-r', 'Stop', { last_assistant_message: 'APPROVED' });
    await H.until((st) => runOf(st, run.id)?.status === 'done');
    run = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(run.outcome, 'done'); assert.ok(!run.history.some((h) => h.event === 'paused'));
    assert.match(run.history.find((h) => h.event === 'evidence').note, new RegExp(`still matches snapshot ${ev.snapshotId}`));
    const x = (await executions(H, run.id)).find((e) => e.step === 'review'); assert.equal(x.evidence.verification.state, 'verified'); assert.deepEqual(x.evidence.verification.changed, []); assert.equal(x.effects.outcome, 'routed');
    // later work cannot change the evidence: commit everything, then remove the checkout
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'later'); write(repo, 'pkg/a.txt', 'rewritten\n'); fs.rmSync(repo, { recursive: true, force: true });
    assert.equal(JSON.stringify((await H.api(`/api/snapshots/${ev.snapshotId}`)).body), before, 'the manifest is byte for byte what it was');
    r = await read('source?path=a.txt&from=2&to=2&context=1'); assert.deepEqual(r.body.lines.map((l) => l.text), ['a', 'B', 'c']);
    r = await read('diff?path=a.txt'); assert.equal(r.body.lines.at(-1).text, '+e');
    assert.ok(fs.existsSync(path.join(H.tmp, 'hub', 'artifacts', 'blobs')), 'blobs live under the hub home');
    assert.equal((await H.api('/api/state')).body.hub.evidence.dir, path.join(H.tmp, 'hub', 'artifacts', 'blobs'));
  } finally { await H.stop(); rmrf(H.tmp); }
});

test('limits: oversized files and files past the count are left out visibly and the snapshot is incomplete; a capture under a changing workspace is retried and then reported, never published half-read', async () => {
  const H = await startHub({ env: { AGENTHUB_SNAPSHOT_FILE_BYTES: '40', AGENTHUB_SNAPSHOT_MAX_FILES: '2' } });
  try {
    assert.equal((await H.api(`/api/flows/${FLOW.id}`, FLOW, 'PUT')).status, 200);
    const repo = makeRepo(path.join(H.tmp, 'lim'));
    await H.hook('claude', 'l-w', 'SessionStart', { cwd: repo }); await H.hook('codex', 'l-r', 'SessionStart');
    let run = (await H.api('/api/runs', { flowId: FLOW.id, bindings: { w: 'claude:l-w', r: 'codex:l-r' } })).body;
    await H.hook('claude', 'l-w', 'UserPromptSubmit', { prompt: 'go', cwd: repo });
    write(repo, 'a.txt', 'small\n'); write(repo, 'big.txt', 'x'.repeat(100)); write(repo, 'c.txt', 'third\n');
    await H.hook('claude', 'l-w', 'Stop', { last_assistant_message: 'done', cwd: repo });
    run = await reach(H, run.id, 'review', 'codex:l-r');
    const s = (await H.api(`/api/snapshots/${run.execution.evidence.snapshotId}`)).body;
    assert.equal(s.state, 'incomplete'); assert.equal(s.incomplete.reason, 'limits'); assert.deepEqual(s.limits, { fileBytes: 40, totalBytes: 64 << 20, maxFiles: 2 });
    assert.deepEqual(s.files.map((f) => [f.path, f.omitted?.reason || null, f.after?.bytes ?? null]), [['a.txt', null, 6], ['big.txt', 'oversized', 100], ['c.txt', 'limit', 6]], 'what is left out keeps its size');
    assert.equal(run.execution.evidence.state, 'incomplete'); assert.match(await lastPrompt(H, 'codex:l-r', /^review sn/), /incomplete: limits/);
    // files over the limits still count for the comparison by their size: nothing changed, so the review completes without a pause
    await H.hook('codex', 'l-r', 'UserPromptSubmit', { prompt: 'r' }); await H.hook('codex', 'l-r', 'Stop', { last_assistant_message: 'CHANGES REQUESTED' });
    run = await reach(H, run.id, 'work', 'claude:l-w');
    assert.equal((await executions(H, run.id)).find((e) => e.step === 'review').evidence.verification.state, 'verified');
    // the next round: the oversized file grows and the file past the count limit changes size: both are drift, by size alone
    await H.hook('claude', 'l-w', 'UserPromptSubmit', { prompt: 'go', cwd: repo }); await H.hook('claude', 'l-w', 'Stop', { last_assistant_message: 'done', cwd: repo });
    run = await reach(H, run.id, 'review', 'codex:l-r');
    write(repo, 'big.txt', 'x'.repeat(101)); write(repo, 'c.txt', 'third, longer\n');
    await H.hook('codex', 'l-r', 'UserPromptSubmit', { prompt: 'r' }); await H.hook('codex', 'l-r', 'Stop', { last_assistant_message: 'APPROVED' });
    run = await paused(H, run.id);
    assert.equal(run.gate.kind, 'evidence'); assert.deepEqual(run.gate.verification.changed.map((c) => c.path), ['big.txt', 'c.txt']);
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'accept', since: run.gate.since })).status, 200);
    await H.until((st) => runOf(st, run.id)?.status === 'done'); assert.equal((await H.api(`/api/runs/${run.id}`)).body.outcome, 'done');
  } finally { await H.stop(); rmrf(H.tmp); }
  // changed during capture: the service's own passes disagree (a writer keeps modifying files); nothing is published as evidence
  const { Snapshots } = await import('../../server/flows/evidence/snapshots.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-snap-race-'));
  try {
    const repo = makeRepo(path.join(dir, 'race')); write(repo, 'f.txt', 'v0\n');
    const hub = { log: () => {}, db: null, flows: { history: () => {}, cwdOfSession: () => repo } };
    const S = new Snapshots(hub, { home: dir });
    const ws = await S.baselineOf(fs.realpathSync(repo));
    let n = 0; const original = S.captureEntries.bind(S);
    S.captureEntries = async (...args) => { n += 1; write(repo, 'f.txt', `v${n}\n`); return original(...args); }; // a write lands between the two listings, every time
    const r = await S.captureWorkspace(ws, { rules: [] });
    assert.equal(r.state, 'failed'); assert.equal(r.manifest.incomplete.reason, 'workspace changed during capture'); assert.equal(r.manifest.passes, 3); assert.deepEqual(r.manifest.files, []); assert.equal(r.blobs.size, 0);
    S.captureEntries = original;
    const ok = await S.captureWorkspace(ws, { rules: [] });
    assert.equal(ok.state, 'complete'); assert.deepEqual(ok.manifest.files.map((f) => [f.path, f.status, f.untracked]), [['f.txt', 'added', true]]); assert.equal(ok.manifest.passes, 1);
  } finally { rmrf(dir); }
});

test('a worktree plan is the base of a launched role\'s tree (worktree-plan), recorded before its first instruction', async () => {
  const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-fakebin-'));
  for (const agent of ['claude', 'codex']) { const f = path.join(BIN, agent); fs.writeFileSync(f, `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, 'test', 'fake-agent.mjs')}" ${agent} "$@"\n`); fs.chmodSync(f, 0o755); }
  const H = await startHub({ env: { PATH: `${BIN}:/usr/bin:/bin`, AGENTHUB_HOLD_SECONDS: '30', AGENTHUB_LAUNCH_TIMEOUT_SECONDS: '30' } });
  try {
    const repo = makeRepo(path.join(H.tmp, 'wt')); write(repo, 'fake-agent.json', JSON.stringify({ claude: { mode: 'ok' }, codex: { mode: 'ok' } })); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'agents');
    const run = (await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T', maxRounds: 1 }, workspace: { mode: 'shared-worktree', root: repo, suffix: 'ev1' }, launch: { implementer: { provider: 'claude-cli', cwd: repo }, reviewer: { provider: 'codex-cli', cwd: repo } } })).body;
    assert.ok(run.id, JSON.stringify(run));
    const st = await H.until((s) => ['running', 'failed', 'done'].includes(runOf(s, run.id)?.status) && Object.keys(runOf(s, run.id)?.workspaces || {}).length > 0, 30000);
    const R = runOf(st, run.id); assert.notEqual(R.status, 'failed', JSON.stringify(R.history?.slice(-3)));
    const ws = Object.values(R.workspaces); assert.equal(ws.length, 1);
    assert.equal(ws[0].path, fs.realpathSync(R.workspace.trees[0].path)); assert.deepEqual({ ...ws[0].base, at: 0 }, { kind: 'commit', commit: R.workspace.baseCommit, ref: R.workspace.base, source: 'worktree-plan', at: 0 });
    assert.equal(ws[0].members[0].role, 'implementer'); assert.ok(ws[0].initial.entries.length && ws[0].initial.entries.every((e) => e.xy === '??'), `only the fake agent's own files: ${JSON.stringify(ws[0].initial)}`);
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); rmrf(H.tmp); rmrf(BIN); }
});

test('files changed during review: the evidence gate; a repeated completion returns the receipt; Accept with a note keeps the review and its snapshot and goes on to the review gate; a re-review takes a new snapshot under the round limit; an unreadable workspace cannot be checked', async () => {
  const H = await startHub();
  try {
    const repo = makeRepo(path.join(H.tmp, 'drift')); write(repo, 'a.js', '1\n2\n3\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
    await H.hook('claude', 'd-i', 'SessionStart', { cwd: repo }); await H.hook('codex', 'd-r', 'SessionStart');
    let run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:d-i', reviewer: 'codex:d-r' }, params: { task: 'T', maxRounds: 3, humanReview: 'all', testCommand: 'true' } })).body;
    await H.hook('claude', 'd-i', 'UserPromptSubmit', { prompt: 'go', cwd: repo }); write(repo, 'a.js', '1\n2\n3\n4\n');
    await H.hook('claude', 'd-i', 'Stop', { last_assistant_message: 'Implemented', cwd: repo });
    run = await reach(H, run.id, 'review', 'codex:d-r');
    const snap1 = run.execution.evidence.snapshotId; const x1 = run.execution.id;
    assert.match(await lastPrompt(H, 'codex:d-r', /REVIEWER in flow run/), new RegExp(`The hub took review snapshot ${snap1} of that workspace \\(1 changed file\\(s\\) since base \\w{8} \\(head-at-start\\); complete\\)`));
    // the reviewer reads the live tree while the implementer keeps editing: a change still present at completion is drift
    await H.hook('codex', 'd-r', 'UserPromptSubmit', { prompt: 'review' });
    write(repo, 'a.js', '1\n2\n3\n4\n5\n'); write(repo, 'late.js', 'new\n');
    const review = (verdict, id) => ({ schema: 'review.v1', subject: 'code', verdict, summary: 'Summary.', items: verdict === 'approve' ? [] : [{ id, severity: 'major', kind: 'bug', file: 'a.js', lines: [4], step: null, title: `Finding ${id}`, detail: 'Wrong.', suggestion: 'Fix it.' }], notes: null });
    const publish = async (xid, content) => { const p = await H.api('/api/artifacts', { runId: run.id, executionId: xid, role: 'reviewer', schema: 'review.v1', content }); assert.equal(p.status, 201, JSON.stringify(p.body)); return p.body.artifact.id; };
    let r = await complete(H, run.id, x1, { requestId: 'c1', role: 'reviewer', artifactId: await publish(x1, review('changes_requested', 'r1')), summary: 'Changes requested.' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.receipt.evidence.snapshotId, snap1); assert.equal(r.body.receipt.evidence.verification, null, 'acknowledged before the comparison');
    run = await paused(H, run.id);
    assert.equal(run.gate.kind, 'evidence'); assert.equal(run.gate.snapshotId, snap1); assert.equal(run.gate.verification.state, 'drift');
    assert.deepEqual(run.gate.verification.changed, [{ path: 'a.js', change: 'modified' }, { path: 'late.js', change: 'added' }]);
    assert.deepEqual(run.gate.route, { to: 'fix', by: 'field', reason: 'verdict = "changes_requested"' }); assert.equal(run.gate.artifact.kind, 'review'); assert.equal(run.gate.artifact.value.items[0].id, 'r1');
    assert.ok(run.history.some((h) => h.event === 'paused' && h.kind === 'evidence' && /2 file\(s\) changed during the review: a\.js, late\.js/.test(h.note)));
    assert.ok((await H.api('/api/state')).body.alerts.some((a) => a.title === `Run ${run.id}: files changed during the review` && !a.resolved));
    const x = (await executions(H, run.id)).find((e) => e.id === x1); assert.equal(x.effects.state, 'done'); assert.equal(x.effects.outcome, 'evidence-gate'); assert.equal(x.evidence.verification.state, 'drift');
    // the same request again: the recorded receipt, now with the verdict of the comparison; the run does not move twice
    r = await complete(H, run.id, x1, { requestId: 'c1', role: 'reviewer', summary: 'Changes requested.' });
    assert.equal(r.status, 200); assert.equal(r.body.repeated, true); assert.equal(r.body.receipt.evidence.verification.state, 'drift'); assert.equal((await H.api(`/api/runs/${run.id}`)).body.status, 'paused');
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'pass' })).status, 400, 'review actions do not resolve the evidence gate');
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'accept', since: 1 })).status, 409, 'a stale pause is refused');
    // Accept with a note: the review goes on as submitted, to the owner's review gate (humanReview: all) that shows the evidence
    r = await H.api(`/api/runs/${run.id}/gate`, { action: 'accept', note: 'The late edit is mine; the review stands.', since: run.gate.since });
    assert.equal(r.status, 200, JSON.stringify(r.body)); run = r.body;
    assert.equal(run.status, 'paused'); assert.equal(run.gate.kind, undefined); assert.equal(run.gate.step, 'review'); assert.equal(run.gate.evidence.verification.state, 'drift'); assert.equal(run.gate.evidence.accepted.note, 'The late edit is mine; the review stands.');
    assert.ok(run.history.some((h) => h.event === 'evidence-accepted' && h.execution === x1 && /review stands/.test(h.note)));
    assert.ok((await H.api('/api/state')).body.alerts.find((a) => a.title === `Run ${run.id}: files changed during the review`).resolved, 'the warning is resolved, not deleted');
    assert.equal((await executions(H, run.id)).find((e) => e.id === x1).evidence.accepted.note, 'The late edit is mine; the review stands.');
    assert.equal((await H.api(`/api/snapshots/${snap1}`)).body.files[0].after.bytes, 8, 'the snapshot is what the reviewer was given, not the later file');
    assert.deepEqual(run.gate.review.items.map((it) => it.id), ['r1'], 'the findings are untouched');
    // return it: a returned review inherits the snapshot it was given
    r = await H.api(`/api/runs/${run.id}/gate`, { action: 'return', note: 'look again', since: run.gate.since }); assert.equal(r.status, 200, JSON.stringify(r.body)); run = r.body;
    assert.equal(run.status, 'running'); assert.equal(run.execution.kind, 'returned'); assert.equal(run.execution.evidence.snapshotId, snap1); assert.equal(run.execution.evidence.inherited, x1); assert.equal(run.execution.evidence.verification, null);
    const x2 = run.execution.id;
    assert.equal(run.execution.evidence.accepted.note, 'The late edit is mine; the review stands.', 'the owner\'s decision about that snapshot is inherited too');
    // the workspace still differs from the inherited snapshot: compared and recorded again, but not warned about twice
    r = await complete(H, run.id, x2, { requestId: 'c2', role: 'reviewer', artifactId: await publish(x2, review('changes_requested', 'r2')), summary: 'Still wrong.' }); assert.equal(r.status, 200, JSON.stringify(r.body));
    run = await paused(H, run.id); assert.equal(run.gate.kind, undefined); assert.equal(run.gate.evidence.verification.state, 'drift'); assert.equal(run.gate.evidence.inherited, x1); assert.equal(run.gate.evidence.accepted.note, 'The late edit is mine; the review stands.');
    assert.equal(run.history.filter((h) => h.event === 'paused' && h.kind === 'evidence').length, 1, 'one warning for that snapshot');
    r = await H.api(`/api/runs/${run.id}/gate`, { action: 'pass', since: run.gate.since }); assert.equal(r.status, 200, JSON.stringify(r.body));
    // round 2: fix, review; drift again, then a re-review takes a new snapshot of the same step (a visit of its own)
    await reach(H, run.id, 'fix', 'claude:d-i');
    await H.hook('claude', 'd-i', 'UserPromptSubmit', { prompt: 'fix', cwd: repo }); write(repo, 'a.js', '1\n2\n3\n4\n5\n6\n'); await H.hook('claude', 'd-i', 'Stop', { last_assistant_message: 'Fixed', cwd: repo });
    run = await reach(H, run.id, 'review', 'codex:d-r');
    const snap2 = run.execution.evidence.snapshotId; assert.notEqual(snap2, snap1); assert.equal(run.visits.review, 2); const x3 = run.execution.id;
    write(repo, 'a.js', '1\n2\n3\n4\n5\n6\n7\n');
    r = await complete(H, run.id, x3, { requestId: 'c3', role: 'reviewer', summary: 'APPROVED' }); assert.equal(r.status, 200);
    run = await paused(H, run.id); assert.equal(run.gate.kind, 'evidence'); assert.deepEqual(run.gate.verification.changed.map((c) => c.path), ['a.js']);
    r = await H.api(`/api/runs/${run.id}/gate`, { action: 're-review', note: 'take it again', since: run.gate.since }); assert.equal(r.status, 200, JSON.stringify(r.body)); run = r.body;
    assert.equal(run.status, 'running'); assert.equal(run.step, 'review'); assert.equal(run.visits.review, 3); assert.equal(run.execution.kind, 'rereview'); assert.equal(run.execution.parentId, x3);
    run = await reach(H, run.id, 'review', 'codex:d-r');
    const snap3 = run.execution.evidence.snapshotId; assert.ok(snap3 && snap3 !== snap2); assert.equal(run.execution.evidence.inherited, null);
    assert.ok(run.history.some((h) => h.event === 'evidence-rereview' && /take it again/.test(h.note)));
    assert.deepEqual((await H.api(`/api/runs/${run.id}/snapshots`)).body.items.map((s) => s.id), [snap1, snap2, snap3], 'every snapshot stays');
    assert.equal((await H.api(`/api/snapshots/${snap2}/source?path=a.js&from=6`)).body.lines.at(-1).text, '', 'the earlier snapshot is untouched');
    assert.match(await lastPrompt(H, 'codex:d-r', /REVIEWER in flow run/), new RegExp(`review round 3 of 3[\\s\\S]*review snapshot ${snap3}`));
    // the round limit holds: at the last permitted round another re-review is refused; Accept still works
    write(repo, 'a.js', 'changed yet again\n');
    r = await complete(H, run.id, run.execution.id, { requestId: 'c4', role: 'reviewer', summary: 'APPROVED' }); assert.equal(r.status, 200);
    run = await paused(H, run.id); assert.equal(run.gate.kind, 'evidence');
    r = await H.api(`/api/runs/${run.id}/gate`, { action: 're-review', since: run.gate.since }); assert.equal(r.status, 409); assert.match(r.body.error, /visited 3× \(max 3\)/);
    r = await H.api(`/api/runs/${run.id}/gate`, { action: 'accept', since: run.gate.since }); assert.equal(r.status, 200, JSON.stringify(r.body)); run = r.body;
    assert.ok(run.history.some((h) => h.event === 'evidence-accepted' && h.note === 'the owner accepted the review as submitted'), 'no note is fine');
    assert.equal(run.status, 'done', 'a plain-text approval has no review gate: routed straight to the end'); assert.equal(run.outcome, 'approved');
    assert.deepEqual(run.history.filter((h) => h.event === 'routed' && h.step === 'review').map((h) => h.route.to), ['fix', 'finish'], 'each review round was routed once');
    // a workspace that is gone at completion: the comparison cannot be made, which is said, not passed over
    const gone = makeRepo(path.join(H.tmp, 'gone'));
    await H.hook('claude', 'g-i', 'SessionStart', { cwd: gone }); await H.hook('codex', 'g-r', 'SessionStart');
    let run2 = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:g-i', reviewer: 'codex:g-r' }, params: { task: 'T', maxRounds: 2, humanReview: 'off' } })).body;
    await H.hook('claude', 'g-i', 'UserPromptSubmit', { prompt: 'go', cwd: gone }); write(gone, 'b.txt', 'b\n'); await H.hook('claude', 'g-i', 'Stop', { last_assistant_message: 'Implemented', cwd: gone });
    run2 = await reach(H, run2.id, 'review', 'codex:g-r'); const sg = run2.execution.evidence.snapshotId;
    fs.rmSync(gone, { recursive: true, force: true });
    await H.hook('codex', 'g-r', 'UserPromptSubmit', { prompt: 'review' }); await H.hook('codex', 'g-r', 'Stop', { last_assistant_message: 'CHANGES REQUESTED\n1. b.txt is wrong' });
    run2 = await paused(H, run2.id);
    assert.equal(run2.gate.kind, 'evidence'); assert.equal(run2.gate.verification.state, 'unverifiable'); assert.match(run2.gate.verification.error, /the workspace is gone/); assert.deepEqual(run2.gate.verification.changed, []);
    assert.ok(run2.history.some((h) => h.event === 'paused' && /could not check for file changes: the workspace is gone/.test(h.note)));
    assert.equal((await H.api(`/api/snapshots/${sg}/source?path=b.txt`)).body.lines[0].text, 'b', 'the snapshot outlives the workspace');
    r = await H.api(`/api/runs/${run2.id}/gate`, { action: 'accept', since: run2.gate.since }); assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'running'); assert.equal(r.body.step, 'fix', 'no review gate: routed as the review said');
    assert.match(await lastPrompt(H, 'claude:g-i', /Review round 1 from the REVIEWER/), /b\.txt is wrong/);
  } finally { await H.stop(); rmrf(H.tmp); }
});

test('a capture interrupted by a restart is taken before the recovered prompt goes out; an evidence step entered without a capture outcome is never verified by omission; a stop during a capture sends nothing', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-evidence-capture-'));
  const slow = { AGENTHUB_TEST_SNAPSHOT_DELAY_MS: '4000' };
  let H = await startHub({ home, env: slow });
  let run, repo;
  try {
    repo = makeRepo(path.join(home, 'c')); write(repo, 'c.txt', 'c1\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
    await H.hook('claude', 'c-i', 'SessionStart', { cwd: repo }); await H.hook('codex', 'c-r', 'SessionStart');
    run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:c-i', reviewer: 'codex:c-r' }, params: { task: 'T', maxRounds: 2, humanReview: 'off' } })).body;
    await H.hook('claude', 'c-i', 'UserPromptSubmit', { prompt: 'go', cwd: repo }); write(repo, 'c.txt', 'c1\nc2\n'); await H.hook('claude', 'c-i', 'Stop', { last_assistant_message: 'Implemented', cwd: repo });
    // the review step is entered (its execution is open) while its capture is still running
    const st = await H.until((s) => runOf(s, run.id)?.step === 'review' && runOf(s, run.id)?.execution?.step === 'review');
    const R = runOf(st, run.id); assert.equal(R.execution.state, 'open'); assert.equal(R.execution.evidence, undefined, 'no capture outcome yet'); assert.equal(pendingCount(st, 'codex:c-r'), 0, 'no prompt yet');
    await killHard(H);
  } catch (err) { await H.stop(); throw err; }
  H = await startHub({ home });
  try {
    await H.until((s) => pendingCount(s, 'codex:c-r') > 0, 20000);
    const R = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R.status, 'running'); assert.equal(R.step, 'review');
    const snap = R.execution.evidence?.snapshotId; assert.ok(snap, `the capture was taken after the restart: ${JSON.stringify(R.execution)}`); assert.equal(R.execution.evidence.state, 'complete');
    const events = R.history.map((h) => h.event); const i = events.lastIndexOf('resumed');
    assert.ok(i > 0 && events.indexOf('snapshot', i) > i && events.indexOf('delivered', i) > events.indexOf('snapshot', i), `resumed, then the snapshot, then the prompt: ${JSON.stringify(events)}`);
    assert.equal(R.history.filter((h) => h.event === 'delivered' && h.step === 'review').length, 1, 'delivered once');
    assert.match(await lastPrompt(H, 'codex:c-r', /REVIEWER in flow run/), new RegExp(`review snapshot ${snap} `));
    assert.deepEqual((await H.api(`/api/snapshots/${snap}`)).body.files.map((f) => f.path), ['c.txt']);
    // the review completes against that snapshot: a change made meanwhile is drift
    write(repo, 'c.txt', 'c1\nc2\nc3\n');
    await H.hook('codex', 'c-r', 'UserPromptSubmit', { prompt: 'review' }); await H.hook('codex', 'c-r', 'Stop', { last_assistant_message: 'APPROVED' });
    let P = await paused(H, run.id); assert.equal(P.gate.kind, 'evidence'); assert.deepEqual(P.gate.verification.changed, [{ path: 'c.txt', change: 'modified' }]);
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'accept', since: P.gate.since })).status, 200);
    await H.until((s) => runOf(s, run.id)?.status === 'done');
    // a row recorded without any capture outcome (a hub from before evidence existed): the completion cannot claim a comparison it never made
    await H.hook('claude', 'n-i', 'SessionStart', { cwd: repo }); await H.hook('codex', 'n-r', 'SessionStart');
    let run2 = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:n-i', reviewer: 'codex:n-r' }, params: { task: 'T', maxRounds: 2, humanReview: 'off' } })).body;
    await H.hook('claude', 'n-i', 'UserPromptSubmit', { prompt: 'go', cwd: repo }); await H.hook('claude', 'n-i', 'Stop', { last_assistant_message: 'Implemented', cwd: repo });
    run2 = await reach(H, run2.id, 'review', 'codex:n-r'); const xid = run2.execution.id; assert.ok(run2.execution.evidence?.snapshotId);
    await killHard(H);
    const db = new DatabaseSync(path.join(home, 'hub', 'state.db'));
    try { db.prepare('UPDATE step_executions SET evidence = NULL WHERE id = ?').run(xid); const data = JSON.parse(db.prepare('SELECT data FROM runs WHERE id = ?').get(run2.id).data); delete data.execution.evidence; db.prepare('UPDATE runs SET data = ? WHERE id = ?').run(JSON.stringify(data), run2.id); } finally { db.close(); }
    H = await startHub({ home });
    await H.hook('codex', 'n-r', 'UserPromptSubmit', { prompt: 'review' }); await H.hook('codex', 'n-r', 'Stop', { last_assistant_message: 'APPROVED' });
    P = await paused(H, run2.id);
    assert.equal(P.gate.kind, 'evidence'); assert.equal(P.gate.verification.state, 'unverifiable'); assert.match(P.gate.verification.error, /no snapshot was recorded for this review/);
    assert.equal((await executions(H, run2.id)).find((e) => e.id === xid).evidence.state, 'failed');
    await H.api(`/api/runs/${run2.id}/stop`, {});
  } finally { await H.stop(); }
  // a stop while the capture runs: the execution is cancelled and no prompt follows the capture
  H = await startHub({ home, env: slow });
  try {
    await H.hook('claude', 's-i', 'SessionStart', { cwd: repo }); await H.hook('codex', 's-r', 'SessionStart');
    let run3 = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:s-i', reviewer: 'codex:s-r' }, params: { task: 'T', maxRounds: 2 } })).body;
    await H.hook('claude', 's-i', 'UserPromptSubmit', { prompt: 'go', cwd: repo }); write(repo, 'c.txt', 'c1\nc2\nc3\nc4\n'); await H.hook('claude', 's-i', 'Stop', { last_assistant_message: 'Implemented', cwd: repo });
    await H.until((s) => runOf(s, run3.id)?.step === 'review' && runOf(s, run3.id)?.execution?.step === 'review');
    const stopped = await H.api(`/api/runs/${run3.id}/stop`, {}); assert.equal(stopped.status, 200); assert.equal(stopped.body.status, 'stopped');
    await sleep(5500); // past the capture delay
    run3 = (await H.api(`/api/runs/${run3.id}`)).body;
    const events = run3.history.map((h) => h.event); const at = events.indexOf('stopped');
    assert.ok(at > 0 && !events.slice(at).some((e) => ['delivered', 'snapshot', 'waiting'].includes(e)), `nothing after the stop: ${JSON.stringify(events)}`);
    assert.equal(run3.execution.state, 'cancelled'); assert.equal(run3.execution.evidence, undefined);
    assert.equal((await H.api('/api/sessions/codex:s-r')).body.outbox.length, 0, 'the reviewer was sent nothing');
    assert.deepEqual((await H.api(`/api/runs/${run3.id}/snapshots`)).body.items, [], 'nothing was published as evidence of a stopped run');
  } finally { await H.stop(); rmrf(home); }
});

test('budgets: patches count against the total and every omission makes the snapshot incomplete; a non-Git file over the hashing limit is compared by size and time, listed when it changed and never taken as unchanged', async () => {
  let H = await startHub({ env: { AGENTHUB_SNAPSHOT_TOTAL_BYTES: '120' } });
  try {
    assert.equal((await H.api(`/api/flows/${FLOW.id}`, FLOW, 'PUT')).status, 200);
    const repo = makeRepo(path.join(H.tmp, 'budget')); write(repo, 'a.txt', 'a\n'); write(repo, 'big.txt', 'x'.repeat(199) + '\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
    await H.hook('claude', 'bd-w', 'SessionStart', { cwd: repo }); await H.hook('codex', 'bd-r', 'SessionStart');
    let run = (await H.api('/api/runs', { flowId: FLOW.id, bindings: { w: 'claude:bd-w', r: 'codex:bd-r' } })).body;
    await H.hook('claude', 'bd-w', 'UserPromptSubmit', { prompt: 'go', cwd: repo }); write(repo, 'a.txt', 'a\nb\n'); git(repo, 'rm', '-q', 'big.txt');
    await H.hook('claude', 'bd-w', 'Stop', { last_assistant_message: 'done', cwd: repo });
    run = await reach(H, run.id, 'review', 'codex:bd-r');
    const s = (await H.api(`/api/snapshots/${run.execution.evidence.snapshotId}`)).body;
    const by = Object.fromEntries(s.files.map((f) => [f.path, f]));
    assert.ok(by['a.txt'].patch.hash && by['a.txt'].after.hash && by['a.txt'].before.hash, 'the small change fits whole');
    assert.equal(by['big.txt'].status, 'deleted'); assert.equal(by['big.txt'].before.omitted, 'limit'); assert.equal(by['big.txt'].patch.omitted, 'limit'); assert.equal(by['big.txt'].patch.bytes > 120, true);
    assert.ok(s.totals.bytes <= 120, `stored ${s.totals.bytes} bytes within the budget`);
    assert.equal(s.state, 'incomplete'); assert.equal(s.incomplete.reason, 'limits'); assert.match(s.incomplete.detail, /1 file\(s\) have content, base content or a patch left out/);
    const d = await H.api(`/api/snapshots/${s.id}/diff?path=big.txt`); assert.equal(d.status, 422); assert.equal(d.body.omitted.reason, 'limit');
    assert.equal((await H.api(`/api/snapshots/${s.id}/source?path=big.txt&side=before`)).status, 422);
    assert.match(await lastPrompt(H, 'codex:bd-r', /^review sn/), /incomplete: limits/);
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); rmrf(H.tmp); }
  H = await startHub({ env: { AGENTHUB_SNAPSHOT_FILE_BYTES: '100' } });
  try {
    assert.equal((await H.api(`/api/flows/${FLOW.id}`, FLOW, 'PUT')).status, 200);
    const plain = path.join(H.tmp, 'plain'); fs.mkdirSync(plain); write(plain, 'small.txt', 'small\n'); write(plain, 'huge.txt', 'A'.repeat(149) + '\n');
    await H.hook('claude', 'hg-w', 'SessionStart', { cwd: plain }); await H.hook('codex', 'hg-r', 'SessionStart');
    let run = (await H.api('/api/runs', { flowId: FLOW.id, bindings: { w: 'claude:hg-w', r: 'codex:hg-r' } })).body;
    const ws = Object.values((await H.api(`/api/runs/${run.id}`)).body.workspaces)[0];
    assert.equal(ws.base.manifest.unhashed, 1); assert.match(ws.coverage.note, /1 file\(s\) over the hashing limits are compared by size and modification time only/); assert.equal(ws.error, null);
    // the same length, other content: a hash would tell, and so does the modification time
    await H.hook('claude', 'hg-w', 'UserPromptSubmit', { prompt: 'go', cwd: plain }); await sleep(20); write(plain, 'huge.txt', 'B'.repeat(149) + '\n');
    await H.hook('claude', 'hg-w', 'Stop', { last_assistant_message: 'done', cwd: plain });
    run = await reach(H, run.id, 'review', 'codex:hg-r');
    let s = (await H.api(`/api/snapshots/${run.execution.evidence.snapshotId}`)).body;
    assert.deepEqual(s.files.map((f) => [f.path, f.status, f.omitted?.reason, f.after.bytes, typeof f.after.mtimeNs]), [['huge.txt', 'modified', 'oversized', 150, 'string']]);
    assert.match(s.files[0].omitted.detail, /changed by size or time since the baseline, content unknown/);
    assert.equal(s.state, 'incomplete'); assert.deepEqual(s.coverage, { unhashed: 1, paths: ['huge.txt'] }); assert.match(s.incomplete.detail, /compared by size and modification time only/);
    // rewritten again during the review: drift, by time alone
    await sleep(20); write(plain, 'huge.txt', 'C'.repeat(149) + '\n');
    await H.hook('codex', 'hg-r', 'UserPromptSubmit', { prompt: 'r' }); await H.hook('codex', 'hg-r', 'Stop', { last_assistant_message: 'APPROVED' });
    run = await paused(H, run.id); assert.equal(run.gate.kind, 'evidence'); assert.deepEqual(run.gate.verification.changed, [{ path: 'huge.txt', change: 'modified' }]);
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'accept', since: run.gate.since })).status, 200);
    await H.until((st) => runOf(st, run.id)?.status === 'done');
    // untouched, the oversized file is still a coverage gap, not drift
    await H.hook('claude', 'hq-w', 'SessionStart', { cwd: plain }); await H.hook('codex', 'hq-r', 'SessionStart');
    let run2 = (await H.api('/api/runs', { flowId: FLOW.id, bindings: { w: 'claude:hq-w', r: 'codex:hq-r' } })).body;
    await H.hook('claude', 'hq-w', 'UserPromptSubmit', { prompt: 'go', cwd: plain }); write(plain, 'small.txt', 'small, edited\n'); await H.hook('claude', 'hq-w', 'Stop', { last_assistant_message: 'done', cwd: plain });
    run2 = await reach(H, run2.id, 'review', 'codex:hq-r');
    s = (await H.api(`/api/snapshots/${run2.execution.evidence.snapshotId}`)).body;
    assert.deepEqual(s.files.map((f) => f.path), ['small.txt']); assert.equal(s.state, 'incomplete'); assert.equal(s.coverage.unhashed, 1);
    await H.hook('codex', 'hq-r', 'UserPromptSubmit', { prompt: 'r' }); await H.hook('codex', 'hq-r', 'Stop', { last_assistant_message: 'APPROVED' });
    await H.until((st) => runOf(st, run2.id)?.status === 'done'); assert.equal((await H.api(`/api/runs/${run2.id}`)).body.outcome, 'done');
    assert.equal((await executions(H, run2.id)).find((e) => e.step === 'review').evidence.verification.state, 'verified');
  } finally { await H.stop(); rmrf(H.tmp); }
});

test('a file over the size limit alone makes the snapshot incomplete; a captured file that cannot be read at completion makes the comparison unverifiable, never a size match', async () => {
  const H = await startHub({ env: { AGENTHUB_SNAPSHOT_FILE_BYTES: '100' } });
  const restore = [];
  try {
    assert.equal((await H.api(`/api/flows/${FLOW.id}`, FLOW, 'PUT')).status, 200);
    // Git: one oversized untracked file and nothing else left out
    const repo = makeRepo(path.join(H.tmp, 'ovs')); write(repo, 's.txt', '1111\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
    await H.hook('claude', 'ov-w', 'SessionStart', { cwd: repo }); await H.hook('codex', 'ov-r', 'SessionStart');
    let run = (await H.api('/api/runs', { flowId: FLOW.id, bindings: { w: 'claude:ov-w', r: 'codex:ov-r' } })).body;
    await H.hook('claude', 'ov-w', 'UserPromptSubmit', { prompt: 'go', cwd: repo }); write(repo, 's.txt', '1112\n'); write(repo, 'big.txt', 'x'.repeat(149) + '\n');
    await H.hook('claude', 'ov-w', 'Stop', { last_assistant_message: 'done', cwd: repo });
    run = await reach(H, run.id, 'review', 'codex:ov-r');
    let s = (await H.api(`/api/snapshots/${run.execution.evidence.snapshotId}`)).body;
    assert.deepEqual(s.files.map((f) => [f.path, f.omitted?.reason || null, !!f.after.hash, typeof f.after.mtimeNs]), [['big.txt', 'oversized', false, 'string'], ['s.txt', null, true, 'string']]);
    assert.equal(s.state, 'incomplete'); assert.equal(s.incomplete.reason, 'limits'); assert.match(s.incomplete.detail, /1 file\(s\) have content, base content or a patch left out by the limits \(100 bytes per file/); assert.equal(s.coverage, null);
    // the captured file is rewritten at the same length and made unreadable: the comparison fails, it does not pass on size
    await sleep(20); write(repo, 's.txt', '2222\n'); fs.chmodSync(path.join(repo, 's.txt'), 0o000); restore.push(path.join(repo, 's.txt'));
    await H.hook('codex', 'ov-r', 'UserPromptSubmit', { prompt: 'r' }); await H.hook('codex', 'ov-r', 'Stop', { last_assistant_message: 'APPROVED' });
    run = await paused(H, run.id);
    assert.equal(run.gate.kind, 'evidence'); assert.equal(run.gate.verification.state, 'unverifiable'); assert.match(run.gate.verification.error, /1 file\(s\) could not be read for the comparison: s\.txt/);
    fs.chmodSync(path.join(repo, 's.txt'), 0o644);
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'accept', since: run.gate.since })).status, 200);
    await H.until((st) => runOf(st, run.id)?.status === 'done');
    // not Git: the same, with the folder's manifest as the base
    const plain = path.join(H.tmp, 'unr'); fs.mkdirSync(plain); write(plain, 'p.txt', '1111\n');
    await H.hook('claude', 'un-w', 'SessionStart', { cwd: plain }); await H.hook('codex', 'un-r', 'SessionStart');
    let run2 = (await H.api('/api/runs', { flowId: FLOW.id, bindings: { w: 'claude:un-w', r: 'codex:un-r' } })).body;
    await H.hook('claude', 'un-w', 'UserPromptSubmit', { prompt: 'go', cwd: plain }); await sleep(20); write(plain, 'p.txt', '1112\n');
    await H.hook('claude', 'un-w', 'Stop', { last_assistant_message: 'done', cwd: plain });
    run2 = await reach(H, run2.id, 'review', 'codex:un-r');
    s = (await H.api(`/api/snapshots/${run2.execution.evidence.snapshotId}`)).body; assert.equal(s.state, 'complete'); assert.ok(s.files[0].after.hash);
    await sleep(20); write(plain, 'p.txt', '2222\n'); fs.chmodSync(path.join(plain, 'p.txt'), 0o000); restore.push(path.join(plain, 'p.txt'));
    await H.hook('codex', 'un-r', 'UserPromptSubmit', { prompt: 'r' }); await H.hook('codex', 'un-r', 'Stop', { last_assistant_message: 'APPROVED' });
    run2 = await paused(H, run2.id);
    assert.equal(run2.gate.kind, 'evidence'); assert.equal(run2.gate.verification.state, 'unverifiable'); assert.match(run2.gate.verification.error, /could not be read for the comparison: p\.txt/);
    fs.chmodSync(path.join(plain, 'p.txt'), 0o644);
    await H.api(`/api/runs/${run2.id}/stop`, {});
  } finally { for (const f of restore) { try { fs.chmodSync(f, 0o644); } catch { /* gone */ } } await H.stop(); rmrf(H.tmp); }
});

test('a hub killed at the evidence gate restarts paused with the gate, the execution\'s evidence and the snapshot; Accept then continues', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-evidence-kill-'));
  let H = await startHub({ home });
  let run, snap, since;
  try {
    const repo = makeRepo(path.join(home, 'k')); 
    await H.hook('claude', 'k-i', 'SessionStart', { cwd: repo }); await H.hook('codex', 'k-r', 'SessionStart');
    run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:k-i', reviewer: 'codex:k-r' }, params: { task: 'T', maxRounds: 2, humanReview: 'off' } })).body;
    await H.hook('claude', 'k-i', 'UserPromptSubmit', { prompt: 'go', cwd: repo }); write(repo, 'k.txt', 'k\n'); await H.hook('claude', 'k-i', 'Stop', { last_assistant_message: 'Implemented', cwd: repo });
    run = await reach(H, run.id, 'review', 'codex:k-r'); snap = run.execution.evidence.snapshotId;
    write(repo, 'k.txt', 'k2\n');
    await H.hook('codex', 'k-r', 'UserPromptSubmit', { prompt: 'review' }); await H.hook('codex', 'k-r', 'Stop', { last_assistant_message: 'APPROVED' });
    run = await paused(H, run.id); since = run.gate.since; assert.equal(run.gate.kind, 'evidence');
    await killHard(H);
  } catch (err) { await H.stop(); throw err; }
  H = await startHub({ home });
  try {
    const R = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R.status, 'paused'); assert.equal(R.gate.kind, 'evidence'); assert.equal(R.gate.since, since); assert.equal(R.gate.snapshotId, snap);
    assert.ok(!R.history.some((h) => h.event === 'resumed'), 'nothing was resumed or compared twice');
    const x = (await executions(H, run.id)).find((e) => e.step === 'review'); assert.equal(x.evidence.verification.state, 'drift'); assert.equal(x.effects.outcome, 'evidence-gate');
    assert.equal((await H.api(`/api/snapshots/${snap}/source?path=k.txt`)).body.lines[0].text, 'k');
    const r = await H.api(`/api/runs/${run.id}/gate`, { action: 'accept', since }); assert.equal(r.status, 200, JSON.stringify(r.body));
    await H.until((st) => runOf(st, run.id)?.status === 'done'); assert.equal((await H.api(`/api/runs/${run.id}`)).body.outcome, 'approved');
    assert.equal(R.history.filter((h) => h.event === 'evidence').length, 1);
  } finally { await H.stop(); rmrf(home); }
});

test('MCP: the reviewer reads its run\'s snapshot through agenthub_snapshot_get (manifest, source, diff); another run\'s handle is refused', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-snap-mcp-'));
  const credential = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.join(home, 'hub', 'mcp'), { recursive: true }); fs.writeFileSync(path.join(home, 'hub', 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 });
  const H = await startHub({ home });
  try {
    const client = async (p, body, method = body ? 'POST' : 'GET', handle = null) => { const r = await fetch(`${H.base}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}`, ...(handle ? { 'x-agenthub-session': handle } : {}) }, body: body ? JSON.stringify(body) : undefined }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, body: j }; };
    const tokenOf = async (sid) => { const box = (await H.api(`/api/sessions/${sid}`)).body.outbox; return (box.map((it) => it.text).join('\n').match(/agenthub-enroll:[A-Za-z0-9_.-]+/g) || []).at(-1); };
    const connectAndProbe = async (sid, requestId) => { const h = (await client('/api/mcp/connect', { token: await tokenOf(sid), requestId })).body.handle; assert.ok(h, 'connected'); assert.equal((await client('/api/mcp/probe', {}, 'POST', h)).status, 200); return h; };
    const repo = makeRepo(path.join(home, 'm')); write(repo, 'm.txt', 'm1\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
    await H.hook('claude', 'm-i', 'SessionStart', { cwd: repo }); await H.hook('codex', 'm-r', 'SessionStart');
    let run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:m-i', reviewer: 'codex:m-r' }, params: { task: 'T', maxRounds: 2 }, artifacts: 'mcp' })).body;
    assert.equal(run.transport, 'mcp');
    const hI = await connectAndProbe('claude:m-i', 'i1');
    await H.until((s) => pendingCount(s, 'claude:m-i') >= 2);
    assert.equal(Object.keys((await H.api(`/api/runs/${run.id}`)).body.workspaces).length, 1, 'the baseline is taken when the released instruction goes out');
    await H.hook('claude', 'm-i', 'UserPromptSubmit', { prompt: 'go', cwd: repo }); write(repo, 'm.txt', 'm1\nm2\n'); write(repo, 'n.txt', 'n\n');
    let r = await client(`/api/runs/${run.id}/executions/current/complete`, { requestId: 'q1', summary: 'Implemented' }, 'POST', hI); assert.equal(r.status, 200, JSON.stringify(r.body));
    await H.until((s) => runOf(s, run.id)?.step === 'review' && runOf(s, run.id)?.awaiting?.role === 'reviewer');
    run = (await H.api(`/api/runs/${run.id}`)).body;
    const snap = run.execution.evidence.snapshotId; assert.ok(snap, 'the snapshot is taken before the held instruction is released');
    const hR = await connectAndProbe('codex:m-r', 'r1');
    await H.until((s) => pendingCount(s, 'codex:m-r') >= 2);
    const prompt = await lastPrompt(H, 'codex:m-r', /REVIEWER in flow run/);
    assert.match(prompt, new RegExp(`review snapshot ${snap} `)); assert.match(prompt, /Read it with agenthub_snapshot_get \(part "manifest" first/);
    r = await client(`/api/runs/${run.id}/context`, null, 'GET', hR); assert.equal(r.body.execution.evidence.snapshotId, snap);
    // the bridge's tool against this hub, with the reviewer's handle
    assert.ok(TOOLS.find((t) => t.name === 'agenthub_snapshot_get').description.includes('never changes'));
    const hub = new HubClient({ hubUrl: H.base, credential });
    let out = await callTool(hub, 'agenthub_snapshot_get', { handle: hR, snapshotId: snap });
    assert.ok(!out.isError, JSON.stringify(out)); assert.deepEqual(out.structuredContent.files.map((f) => [f.path, f.status]), [['m.txt', 'modified'], ['n.txt', 'added']]); assert.equal(out.structuredContent.base.source, 'head-at-start');
    out = await callTool(hub, 'agenthub_snapshot_get', { handle: hR, snapshotId: snap, part: 'source', path: 'm.txt', from: 2, to: 2, context: 0 });
    assert.ok(!out.isError, JSON.stringify(out)); assert.deepEqual(out.structuredContent.lines, [{ n: 2, text: 'm2', hit: true }]);
    out = await callTool(hub, 'agenthub_snapshot_get', { handle: hR, snapshotId: snap, part: 'source', path: 'm.txt', side: 'before' }); assert.deepEqual(out.structuredContent.lines.map((l) => l.text), ['m1', '']);
    out = await callTool(hub, 'agenthub_snapshot_get', { handle: hR, snapshotId: snap, part: 'diff', path: 'n.txt' }); assert.ok(!out.isError); assert.equal(out.structuredContent.lines.at(-1).text, '+n');
    out = await callTool(hub, 'agenthub_snapshot_get', { handle: hR, snapshotId: snap, part: 'diff' }); assert.ok(out.structuredContent.diff.includes('+m2'));
    out = await callTool(hub, 'agenthub_snapshot_get', { handle: hR, snapshotId: snap, part: 'source' }); assert.ok(out.isError); assert.equal(out.structuredContent.code, 'invalid_arguments');
    out = await callTool(hub, 'agenthub_snapshot_get', { handle: hR, snapshotId: 'snnope' }); assert.ok(out.isError); assert.equal(out.structuredContent.code, 'unknown_snapshot');
    // another run's role cannot read it; the owner can
    await H.hook('claude', 'o-i', 'SessionStart', { cwd: repo }); await H.hook('codex', 'o-r', 'SessionStart');
    const other = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:o-i', reviewer: 'codex:o-r' }, params: { task: 'T2' }, artifacts: 'mcp' })).body;
    const hO = (await client('/api/mcp/connect', { token: await tokenOf('claude:o-i'), requestId: 'o1' })).body.handle;
    r = await client(`/api/snapshots/${snap}`, null, 'GET', hO); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_run');
    r = await client(`/api/snapshots/${snap}/source?path=m.txt`, null, 'GET', hO); assert.equal(r.status, 403);
    r = await client(`/api/runs/${run.id}/snapshots`, null, 'GET', hO); assert.equal(r.status, 403);
    r = await client(`/api/snapshots/${snap}`, null, 'GET'); assert.equal(r.status, 401, 'a client needs a handle');
    assert.equal((await H.api(`/api/snapshots/${snap}`)).status, 200, 'the owner reads any snapshot');
    await H.api(`/api/runs/${other.id}/stop`, {});
    // the review completes through the tool path with nothing changed: verified, no pause
    r = await client(`/api/runs/${run.id}/executions/current/complete`, { requestId: 'q2', summary: 'APPROVED' }, 'POST', hR); assert.equal(r.status, 200, JSON.stringify(r.body));
    await H.until((s) => ['done', 'paused'].includes(runOf(s, run.id)?.status));
    run = (await H.api(`/api/runs/${run.id}`)).body; assert.equal(run.status, 'done'); assert.equal(run.outcome, 'approved');
    assert.equal((await executions(H, run.id)).find((e) => e.step === 'review').evidence.verification.state, 'verified');
  } finally { await H.stop(); rmrf(home); }
});
