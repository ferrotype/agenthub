// Check history and re-verification (coordination plan, slice B): a command check runs on the files as
// they are; a message check says it judged the recorded turn; a retry is a new attempt that leaves every
// earlier result and the run's outcome as they were.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startHub, makeRepo } from '../helpers.mjs';
import { runOf, openOf, flow, setup, answer, checksDone } from '../check-helpers.mjs';

test('a command check runs on the current files and a check that edits them is judged by its exit code; a message check judges the turn; a retry is a new attempt that leaves the first round as it was', async () => {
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
    assert.equal(tests.verifies, 'workspace'); assert.equal(tests.pass, true);
    assert.equal(writer.verifies, 'workspace'); assert.equal(writer.pass, true, 'a check that edits the tree passes on its exit code');
    assert.ok(fs.existsSync(path.join(repo, 'made-by-check.txt')));
    assert.equal(clean.verifies, 'workspace'); assert.equal(clean.pass, false, 'two untracked files by now');
    assert.match(clean.detail, /made-by-check\.txt/);
    assert.equal(ok.verifies, 'message'); assert.equal(ok.pass, true);
    for (const c of round.checks) assert.equal(c.provenance, undefined, `${c.id}: no repository capture is recorded`);
    // A retry re-runs the command on the files as they are now: a new attempt, the first round untouched.
    fs.rmSync(path.join(repo, 'pass.flag'));
    const retry = await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement', checkId: 'tests' });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.checks.length, 1);
    assert.equal(retry.body.checks[0].verifies, 'workspace');
    assert.equal(retry.body.checks[0].pass, false, 'today\'s files, not the ones the first round saw');
    assert.notEqual(retry.body.checks[0].attempt, tests.attempt);
    const st = runOf((await H.api('/api/state')).body, run.id);
    const rounds = st.history.filter((h) => h.event === 'checks');
    assert.deepEqual(rounds.map((h) => !!h.retry), [false, true]);
    assert.deepEqual(rounds[0].checks.map((c) => c.pass), [true, true, false, true], 'the first round reads as it was recorded');
    assert.equal(rounds[0].checks[0].attempt, tests.attempt);
    // A retried message check judges the recorded turn again, and says so.
    const again = await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement', checkId: 'ok' });
    assert.equal(again.body.checks[0].verifies, 'message');
    assert.equal(again.body.checks[0].pass, true, 'the recorded "OK implemented", not anything said since');
  } finally { await H.stop(); }
});

test('a shell check reads no Git metadata (in or out of a repository, a broken one included); git-clean runs only its git status', async () => {
  // A git on PATH that logs every invocation, then defers to the real one.
  const realGit = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
  const H0 = { tmp: fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'agenthub-gitlog-')) };
  const bin = path.join(H0.tmp, 'bin'); fs.mkdirSync(bin);
  const log = path.join(H0.tmp, 'git.log');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\t%s\\n' "$PWD" "$*" >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  const H = await startHub({ env: { PATH: `${bin}:${process.env.PATH}` } });
  try {
    const repo = makeRepo(path.join(H.tmp, 'repo'));
    const sub = path.join(repo, 'sub'); fs.mkdirSync(sub);
    const plain = path.join(H.tmp, 'plain'); fs.mkdirSync(plain);
    const broken = makeRepo(path.join(H.tmp, 'broken'));
    fs.writeFileSync(path.join(broken, '.git', 'index'), 'not an index');
    const defs = {
      inRepo: { type: 'shell', label: 'In a repository', command: 'true', cwd: repo },
      inSub: { type: 'shell', label: 'In a subdirectory', command: 'true', cwd: sub },
      outside: { type: 'shell', label: 'Outside a repository', command: 'true', cwd: plain },
      inBroken: { type: 'shell', label: 'In a broken repository', command: 'true', cwd: broken },
      clean: { type: 'git-clean', label: 'Clean tree', cwd: repo },
    };
    const { run, I } = await setup(H, flow('ch-b', Object.keys(defs), defs));
    fs.writeFileSync(log, '');
    const r = await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    const checks = r.history.find((h) => h.event === 'checks').checks;
    assert.deepEqual(checks.map((c) => c.pass), [true, true, true, true, true]);
    const real = (p) => fs.realpathSync(p);
    const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'))
      .filter(([cwd]) => [repo, sub, plain, broken].some((d) => fs.existsSync(cwd) && real(cwd) === real(d)));
    assert.deepEqual(calls.map(([cwd, args]) => [real(cwd), args]), [[real(repo), 'status --porcelain']], 'only the configured git-clean check calls git in a check folder');
    assert.equal(openOf(r).length, 0);
  } finally { await H.stop(); fs.rmSync(H0.tmp, { recursive: true, force: true }); }
});
