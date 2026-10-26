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
