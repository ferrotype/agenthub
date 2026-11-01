import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub, makeRepo } from '../helpers.mjs';
import { canonicalPath } from '../../server/integrations/git.mjs';

test('launched roles keep checks, prompt paths and review context in their launch workspace after shell cd', async () => {
  const H = await startHub();
  try {
    const repo = makeRepo(path.join(H.tmp, 'requested'));
    const child = path.join(repo, 'nested'), other = path.join(H.tmp, 'other-project');
    for (const dir of [child, other]) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'source.js'), 'WRONG WORKSPACE\n'); }
    fs.writeFileSync(path.join(repo, 'source.js'), 'REQUESTED WORKSPACE\n');
    fs.writeFileSync(path.join(repo, 'root.flag'), 'present');
    fs.appendFileSync(path.join(repo, 'README.md'), 'review this root change\n');
    const flow = { id: 'stable-launch-workspace', name: 'Stable workspace', roles: { implementer: {}, reviewer: {} }, params: {}, checks: {
      explicit: { type: 'shell', command: 'test -f root.flag', cwd: '{{roles.implementer.cwd}}' },
      fallback: { type: 'shell', command: 'test -f root.flag' },
      clean: { type: 'git-clean' },
    }, steps: [
      { id: 'work', role: 'implementer', prompt: 'Implement from round {{run.fromRound}}', checks: ['explicit', 'fallback', 'clean'], next: 'review' },
      { id: 'review', role: 'reviewer', prompt: 'Review paths relative to {{roles.implementer.cwd}}', next: 'work' },
    ] };
    assert.equal((await H.api(`/api/flows/${flow.id}`, flow, 'PUT')).status, 200);
    await H.hook('claude', 'reviewer', 'SessionStart');
    const launched = await H.api('/api/runs', { flowId: flow.id, launch: { implementer: { provider: 'codex-app', cwd: repo } }, bindings: { reviewer: 'claude:reviewer' }, hold: false });
    assert.equal(launched.status, 200, JSON.stringify(launched.body));
    const run = launched.body, sid = 'codex:launched-workspace';
    const prompt = new URL(run.launch.implementer.url).searchParams.get('prompt');
    await H.hook('codex', 'launched-workspace', 'UserPromptSubmit', { prompt, cwd: other });
    const blocker = `Workspace setup blocked: actual folder ${other}; requested ${repo}. Select the requested folder in the app, then retry the workspace check.`;
    await H.hook('codex', 'launched-workspace', 'Stop', { last_assistant_message: blocker, cwd: other, turn_id: 'startup-blocked' });
    await H.until(s => s.runs.find(r => r.id === run.id)?.status === 'paused');
    const paused = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(paused.gate.kind, 'workspace');
    assert.equal(paused.visits.work, undefined, 'an initial mismatch does not spend the step budget');
    assert.equal(paused.history.filter(h => h.event === 'checks').length, 0);
    assert.ok(!paused.history.some(h => h.event === 'message' && h.message === blocker), 'a startup blocker is not task output');
    const startup = (await H.api(`/api/sessions/${sid}`)).body;
    assert.ok(startup.messages.some(m => m.text === blocker && m.meta?.launchReady), 'the visible startup explanation is retained');
    assert.equal(startup.outbox.length, 0, 'task instructions wait for the correct workspace');
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'continue' })).status, 409);
    assert.equal((await H.api(`/api/runs/${run.id}/advance`, { stepId: 'review' })).body.status, 'paused');
    assert.equal((await H.api(`/api/runs/${run.id}/code?path=source.js`)).body.code, 'workspace_mismatch');
    assert.equal((await H.api(`/api/runs/${run.id}/diff`)).body.code, 'workspace_mismatch');
    // Canonical aliases (such as /tmp vs /private/tmp) and descendants are the same workspace.
    const alias = path.join(H.tmp, 'alias'); fs.symlinkSync(repo, alias);
    await H.hook('codex', 'launched-workspace', 'UserPromptSubmit', { prompt: 'Use the requested project', cwd: alias });
    assert.equal((await H.api('/api/sessions/' + sid)).body.launchWorkspace.matches, true);
    await H.api(`/api/runs/${run.id}/advance`, { stepId: 'work' });
    await H.hook('codex', 'launched-workspace', 'UserPromptSubmit', { prompt: 'Receive work', cwd: alias });
    await H.until(s => s.runs.find(r => r.id === run.id)?.status === 'running');
    for (const [index, cwd] of [child, repo].entries()) {
      if (index) await H.api(`/api/runs/${run.id}/advance`, { stepId: 'work' });
      await H.hook('codex', 'launched-workspace', 'UserPromptSubmit', { prompt: `work ${index}`, cwd });
      await H.hook('codex', 'launched-workspace', 'Stop', { last_assistant_message: `finished ${index}`, cwd, turn_id: `work-${index}` });
      // The reviewer's prompt follows its workspace baseline: wait for the prompt, not only for the step.
      const state = await H.until(s => s.runs.find(r => r.id === run.id)?.step === 'review' && (s.sessions.find(x => x.id === 'claude:reviewer')?.pendingCount || 0) > 0);
      const result = (await H.api(`/api/runs/${run.id}`)).body;
      assert.equal(state.runs.find(r => r.id === run.id).step, 'review');
      const checks = result.history.filter(h => h.event === 'checks').at(-1).checks;
      for (const check of checks) assert.equal(check.context.cwd, fs.realpathSync(repo));
      assert.deepEqual(checks.slice(0, 2).map(c => c.pass), [true, true]);
      assert.equal(checks[2].pass, false, 'git-clean inspected the dirty launch tree');
      assert.equal(result.stepMessages.work.cwd, repo);
      const review = (await H.api('/api/sessions/claude:reviewer')).body;
      assert.equal(review.outbox.at(-1).text, `Review paths relative to ${repo}`);
      const source = await H.api(`/api/runs/${run.id}/code?path=source.js&cwd=${encodeURIComponent(repo)}&sessionId=${encodeURIComponent(sid)}`);
      assert.equal(source.status, 200, JSON.stringify(source.body));
      assert.equal(source.body.lines[0].text, 'REQUESTED WORKSPACE');
      assert.match((await H.api(`/api/runs/${run.id}/diff`)).body.diff, /review this root change/);
    }
    await H.api(`/api/runs/${run.id}/advance`, { stepId: 'work' });
    await H.hook('codex', 'launched-workspace', 'UserPromptSubmit', { prompt: 'Work elsewhere', cwd: other });
    const before = (await H.api(`/api/runs/${run.id}`)).body;
    await H.hook('codex', 'launched-workspace', 'Stop', { last_assistant_message: 'Wrong tree complete', cwd: other, turn_id: 'wrong-tree' });
    const blocked = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(blocked.status, 'paused'); assert.equal(blocked.gate.kind, 'workspace');
    assert.equal(blocked.history.filter(h => h.event === 'checks').length, before.history.filter(h => h.event === 'checks').length);
    assert.equal(blocked.lastMessage, before.lastMessage, 'the mismatched result is not a review handoff');
    const checkStateBeforeRetry = blocked.checkState;
    const refused = await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'work' });
    assert.equal(refused.status, 409);
    const afterRetry = (await H.api(`/api/runs/${run.id}`)).body;
    assert.deepEqual(afterRetry.checkState, checkStateBeforeRetry, 'a refused retry creates no attempt or failure');
    assert.equal(afterRetry.history.length, blocked.history.length);
    assert.equal(blocked.gate.extra.fromSession, sid);
    assert.equal(blocked.gate.extra.fromStep, 'work');
    assert.equal(blocked.gate.extra.message, undefined);
    assert.equal(blocked.gate.extra.checksText, undefined);
    await H.hook('codex', 'launched-workspace', 'UserPromptSubmit', { prompt: 'Correct project', cwd: child });
    const resumed = await H.api(`/api/runs/${run.id}/gate`, { action: 'continue', since: blocked.gate.since });
    assert.equal(resumed.status, 200); assert.equal(resumed.body.status, 'running');
    assert.equal(resumed.body.visits.work, blocked.visits.work, 'workspace correction does not spend another repair round');
    const session = (await H.api('/api/sessions/' + sid)).body;
    const redelivered = session.outbox.at(-1);
    assert.equal(redelivered.text, `Implement from round ${blocked.visits.work}`);
    assert.equal(session.messages.find(m => m.id === redelivered.id).meta.from, sid, 'the repeated prompt retains its sender provenance');
    assert.equal((await H.api('/api/state')).body.alerts.some(a => a.key?.startsWith('workspace-gate:' + run.id) && !a.resolved), false);
  } finally { await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); }
});

test('desktop workspace containment compares canonical paths, including descendants that do not exist yet', async () => {
  const H = await startHub();
  try {
    // H.tmp lives under os.tmpdir(): on macOS /var/folders/… whose real path is /private/var/folders/….
    const repo = makeRepo(path.join(H.tmp, 'desk-requested'));
    fs.mkdirSync(path.join(repo, 'nested'));
    const outside = path.join(H.tmp, 'desk-outside'); fs.mkdirSync(outside);
    const alias = path.join(H.tmp, 'desk-alias'); fs.symlinkSync(repo, alias);
    const escape = path.join(repo, 'escape'); fs.symlinkSync(outside, escape);
    // A link to a folder one level down outside: `link/..` is that folder's real parent, not the requested tree.
    fs.mkdirSync(path.join(outside, 'child'));
    const up = path.join(repo, 'up'); fs.symlinkSync(path.join(outside, 'child'), up);
    const run = (await H.api('/api/runs', { flowId: 'review-only', launch: { reviewer: { provider: 'codex-app', cwd: repo } } })).body;
    const prompt = new URL(run.launch.reviewer.url).searchParams.get('prompt');
    await H.hook('codex', 'desk-canon', 'UserPromptSubmit', { prompt, cwd: repo });
    await H.until((s) => s.runs.find((r) => r.id === run.id)?.status === 'running');
    const cases = [
      [repo, true], [fs.realpathSync(repo), true], [`${repo}/`, true],
      [path.join(repo, 'nested'), true], [path.join(alias, 'nested'), true],
      // Not created yet: compared through the nearest existing ancestor, never as a raw string.
      [path.join(repo, 'wp-site', 'src'), true], [path.join(fs.realpathSync(repo), 'wp-site', 'src'), true], [path.join(alias, 'later'), true],
      [`${repo}-sibling`, false], [path.join(`${repo}-sibling`, 'src'), false], [outside, false],
      [escape, false], [path.join(escape, 'missing'), false],
      // `..` after a symlink follows the link first (as the shell's physical cwd does), existing or missing beyond it.
      [`${up}/..`, false], [`${up}/../missing`, false], [`${up}/../missing/deeper`, false], [`${up}/../child`, false],
      [`${up}/../../desk-requested`, true], [`${repo}/nested/..`, true], [`${repo}/nested/../not-yet`, true], [`${alias}/nested/../later`, true],
    ];
    for (const [cwd, matches] of cases) {
      await H.hook('codex', 'desk-canon', 'UserPromptSubmit', { prompt: `in ${cwd}`, cwd });
      const ws = (await H.api('/api/sessions/codex:desk-canon')).body.launchWorkspace;
      assert.equal(ws?.matches, matches, `${cwd} → ${JSON.stringify(ws)}`);
      assert.equal(ws.requested, repo, 'the requested folder is reported as given');
      // The same comparison guards the review source: a mismatch is refused, never read.
      if (!matches) assert.equal((await H.api(`/api/runs/${run.id}/diff?role=reviewer`)).body.code, 'workspace_mismatch', cwd);
    }
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); }
});

test('canonicalPath follows symlinks before applying .., keeping only a missing tail as written', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-canon-')));
  try {
    fs.mkdirSync(path.join(root, 'req', 'nested'), { recursive: true }); fs.mkdirSync(path.join(root, 'outside', 'child'), { recursive: true });
    fs.symlinkSync(path.join(root, 'outside', 'child'), path.join(root, 'req', 'link'));
    const alias = path.join(path.dirname(root), `${path.basename(root)}-alias`); fs.symlinkSync(root, alias);
    for (const native of [false, true]) {
      const c = (p) => canonicalPath(p, { native });
      assert.equal(c(path.join(root, 'req', 'link')), path.join(root, 'outside', 'child'));
      assert.equal(c(`${root}/req/link/..`), path.join(root, 'outside'), 'existing: the link target\'s parent');
      assert.equal(c(`${root}/req/link/..`), fs.realpathSync.native(`${root}/req/link/..`), 'agrees with realpath(3) for an existing path');
      assert.equal(c(`${root}/req/link/../missing/x`), path.join(root, 'outside', 'missing', 'x'), 'missing beyond ..');
      assert.equal(c(`${alias}/req/nested/../not-yet`), path.join(root, 'req', 'not-yet'), 'alias + .. + missing');
      assert.equal(c(`${alias}/req/link/../nested`), path.join(root, 'outside', 'nested'), 'not the lexical req/nested');
      assert.equal(c(`${alias}/req/link/../../req`), path.join(root, 'req'), 'two levels up from the target');
    }
    fs.unlinkSync(alias);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
