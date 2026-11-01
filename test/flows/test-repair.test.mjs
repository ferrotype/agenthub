// Exercise the shipped flows through real hooks, without launching agent processes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub, makeRepo } from '../helpers.mjs';
import { openFailures } from '../../server/flows/checks.mjs';
import { formatChecks } from '../../server/flows/engine.mjs';

// Deliberately exceed the unheld Stop hook's 50 ms response window, like real tests.
const command = "sleep 0.1; test -f pass.flag || { seq 1 70; echo 'Missing pass.flag'; exit 7; }";
const review = (verdict, items = []) => JSON.stringify({ schema: 'review.v1', subject: 'code', verdict, summary: 'Review complete', items, notes: null });

async function setup(t, flowId, testCommand = command) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-test-repair-'));
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  // These session ids belong to the fixture, not to a real Codex process. Keep delivery in the
  // outbox: the installed CLI's queue command can outlive the hub and write into HOME during removal.
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const h = await startHub({ home, env: { PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` } });
  fs.writeFileSync(path.join(home, 'inventory.json'), JSON.stringify({ task: 'flow-test-repair', root: home, ownedPids: [h.child.pid], sessions: ['codex:i', 'claude:r', 'claude:i', 'codex:r', 'codex:p'], liveHubUsed: false, cleanup: 'Stop fixture hub, then remove this exact root.' }));
  t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const cwd = makeRepo(path.join(h.tmp, 'workspace'));
  // Cover both directions: the live run uses a Codex implementer and Claude reviewer.
  const bindings = flowId === 'implement-review'
    ? { implementer: 'codex:i', reviewer: 'claude:r' }
    : { implementer: 'claude:i', reviewer: 'codex:r', planner: 'codex:p' };
  for (const sid of Object.values(bindings)) {
    const [agent, raw] = sid.split(':');
    await h.hook(agent, raw, 'SessionStart', { cwd });
  }
  const created = await h.api('/api/runs', { flowId, bindings, params: { task: flowId === 'implement-review' ? '' : 'Implement the agreed feature', testCommand, maxRounds: 3, humanReview: 'off' } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.id;
  // Planning/schema routing is covered separately; start this fixture at the code stage.
  if (flowId === 'plan-implement-review') assert.equal((await h.api(`/api/runs/${id}/advance`, { stepId: 'implement' })).status, 200);
  const run = () => h.api(`/api/runs/${id}`).then(r => r.body);
  const session = role => h.api(`/api/sessions/${bindings[role]}`).then(r => r.body);
  let turnId = 0;
  const turn = async (role, text, next) => {
    const previous = await run();
    const [agent, raw] = bindings[role].split(':');
    await h.hook(agent, raw, 'UserPromptSubmit', { cwd, prompt: `test turn ${++turnId}` });
    const stopped = await h.hook(agent, raw, 'Stop', { cwd, last_assistant_message: text });
    const recipient = next === 'review' ? bindings.reviewer : next === 'fix' ? bindings.implementer : null;
    const terminal = ['finish', 'tests-failed'].includes(next);
    const settled = r => r?.step === next && (terminal ? r.status === 'done' :
      r.execution?.id !== previous.execution?.id && r.history.some(e => e.event === 'delivered' && e.execution === r.execution.id));
    const state = await h.until(s => settled(s.runs.find(r => r.id === id)) && (!recipient || s.sessions.some(x => x.id === recipient && x.pendingCount > 0)), 10000);
    const r = state.runs.find(r => r.id === id);
    assert.ok(settled(r), `the ${next} transition finishes: ${h.log()}`);
    if (recipient) assert.ok(state.sessions.some(x => x.id === recipient && x.pendingCount > 0), `the ${next} instruction is queued`);
    return { stopped, run: r };
  };
  const pass = () => fs.writeFileSync(path.join(cwd, 'pass.flag'), 'passed');
  const fail = () => fs.rmSync(path.join(cwd, 'pass.flag'), { force: true });
  return { h, cwd, run, session, turn, pass, fail };
}

for (const flowId of ['implement-review', 'plan-implement-review']) {
  test(`${flowId}: failed tests go to the implementer before review, including review fixes`, async t => {
    const f = await setup(t, flowId);
    const first = await f.turn('implementer', 'Feature implemented', 'fix-tests');
    const implementer = await f.session('implementer');
    const feedback = first.stopped.body.reason || implementer.outbox.find(m => m.text.includes('The automated tests failed.'))?.text;
    assert.ok(feedback, 'the repair reaches the same implementer, either through Stop or its mailbox after the checks finish');
    assert.ok(feedback.includes(command));
    assert.ok(feedback.includes(fs.realpathSync(f.cwd)));
    assert.match(feedback, /exit 7/);
    assert.match(feedback, /Missing pass.flag/);
    assert.equal(first.run.visits.review, undefined);
    assert.equal((await f.session('reviewer')).pendingCount, 0, 'no review is queued for failing code');
    assert.equal(openFailures(first.run.checkState).length, 1);

    f.pass();
    let { run } = await f.turn('implementer', 'Complete feature summary, tests now pass', 'review');
    assert.equal(run.visits.review, 1);
    assert.equal(openFailures(run.checkState).length, 0, 'the repair pass resolves the original failure');
    assert.ok((await f.session('reviewer')).outbox.some(m => m.text.includes('Complete feature summary, tests now pass')));

    const finding = { id: 'r1', severity: 'major', kind: 'bug', file: 'README.md', lines: [1], step: null, title: 'Preserve the empty-input guard', detail: 'Empty input must not crash.', suggestion: 'Keep the guard and cover it with a test.' };
    await f.turn('reviewer', review('changes_requested', [finding]), 'fix');
    const delivered = await f.session('implementer');
    assert.ok(delivered.outbox.some(m => m.text.includes(finding.title)), 'the review findings reach the same implementer');
    f.fail();
    ({ run } = await f.turn('implementer', 'Added guard, but tests need repair', 'fix-tests'));
    assert.equal(run.visits.review, 1, 'failed review fixes do not start another review');
    assert.equal(run.artifacts.reviews.at(-1).value.items[0].title, finding.title, 'the review remains available during test repair');
    f.pass();
    ({ run } = await f.turn('implementer', 'Guard preserved, complete feature tested', 'review'));
    assert.equal(run.visits.review, 2, 'test repairs do not consume review rounds');
    assert.equal(openFailures(run.checkState).length, 0);
    ({ run } = await f.turn('reviewer', review('approve'), 'finish'));
    assert.equal(run.status, 'done');
    assert.equal(run.outcome, 'approved');
  });

  for (const passLast of [true, false]) {
    test(`${flowId}: ${passLast ? 'a pass on the last test-repair visit proceeds' : 'repeated failures stop without asking for review'}`, async t => {
      const f = await setup(t, flowId);
      await f.turn('implementer', 'First implementation', 'fix-tests');
      await f.turn('implementer', 'First repair still fails', 'fix-tests');
      await f.turn('implementer', 'Second repair still fails', 'fix-tests');
      if (passLast) f.pass();
      const { run } = await f.turn('implementer', 'Third repair completed', passLast ? 'review' : 'tests-failed');
      assert.equal(run.visits['fix-tests'], 3);
      if (passLast) {
        assert.equal(run.visits.review, 1);
        assert.equal(openFailures(run.checkState).length, 0);
      } else {
        assert.equal(run.status, 'done');
        assert.equal(run.outcome, 'failed');
        assert.equal(run.visits.review, undefined);
        assert.equal(openFailures(run.checkState).length, 1);
        assert.equal((await f.session('reviewer')).pendingCount, 0);
      }
    });
  }

  test(`${flowId}: no configured or detected test command still allows review`, async t => {
    const f = await setup(t, flowId, '');
    const { run } = await f.turn('implementer', 'Ready for review without a test command', 'review');
    assert.equal(run.lastChecks[0].skipped, true);
    assert.equal(run.visits['fix-tests'], undefined);
  });
}

test('failed shell feedback retains command, cwd and exit status when output is long', () => {
  const command = 'printf "multi\nline"; npm test';
  const text = formatChecks([{ type: 'shell', label: 'Tests pass', pass: false, context: { command, cwd: '/workspace' }, detail: `$ ${command}\nexit -1 (timed out)\n${'verbose test output\n'.repeat(100)}Last failure` }]);
  assert.match(text, /cwd: \/workspace/);
  assert.ok(text.includes('npm test'));
  assert.match(text, /exit -1 \(timed out\)/);
  assert.match(text, /Last failure/);
  assert.ok(text.length < 1800, 'output stays bounded');
});

test('review-only keeps a failed test at a check gate without asking its reviewer to edit', async t => {
  const h = await startHub();
  t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true }); });
  await h.hook('claude', 'r', 'SessionStart');
  const created = await h.api('/api/runs', { flowId: 'review-only', bindings: { reviewer: 'claude:r' }, params: { base: 'HEAD', testCommand: 'exit 1' } });
  assert.equal(created.status, 200);
  await h.hook('claude', 'r', 'UserPromptSubmit', { prompt: 'Review now' });
  await h.hook('claude', 'r', 'Stop', { last_assistant_message: 'APPROVED' });
  const state = await h.until(s => s.runs.find(r => r.id === created.body.id)?.status === 'paused');
  const run = state.runs.find(r => r.id === created.body.id);
  assert.equal(run.gate.kind, 'checks');
  assert.equal(run.step, 'review');
  assert.equal(state.sessions.find(s => s.id === 'claude:r').pendingCount, 0);
});
