import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expandCollaboration, collaborationPlanErrors } from '../../server/flows/collaborations.mjs';
import { validateFlow } from '../../server/flows/engine.mjs';
import { cooperativeFixture, plan, task } from './cooperative-helpers.mjs';

const base = mode => JSON.parse(fs.readFileSync(new URL(`../../flows/cooperative-${mode}.json`, import.meta.url)));
test('cooperative flow definitions and task graph validate bounded ownership and assignments', () => {
  for (const mode of ['board', 'coordinator']) assert.deepEqual(validateFlow(base(mode)), []);
  assert.throws(() => expandCollaboration(base('board'), []), /2–12/);
  assert.throws(() => expandCollaboration(base('board'), Array(13).fill({})), /2–12/);
  const flow = expandCollaboration(base('coordinator'), [{ instructions: 'backend' }, { instructions: 'tests' }]);
  assert.deepEqual(Object.keys(flow.roles), ['planner','coordinator','worker1','worker2']);
  const check = value => collaborationPlanErrors({ flow }, { role: 'coordinator' }, value);
  assert.deepEqual(check(plan([task('a', 'src', [], 'worker1'), task('b', 'src/b.js', ['a'], 'worker2')])), []);
  assert.match(check(plan()).map(e => e.message).join('\n'), /assign one of/);
  assert.match(check(plan([task('a', 'a.txt', ['b'], 'worker1'), task('b', 'b.txt', ['a'], 'worker2')])).map(e => e.message).join('\n'), /cycle/);
  for (const file of ['/tmp/a', '../a', 'src/../a', './a', '.git/config', 'src/*.js', 'a\\b', ' a ']) assert.ok(check(plan([task('a', file, [], 'worker1')])).length, file);
});

for (const mode of ['board', 'coordinator']) test(`${mode}: planner and verifier handoffs must keep the selected shared checkout`, async t => {
  const f = await cooperativeFixture(t), run = await f.start(mode), planner = await f.connect(run, 'planner');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const other = path.join(f.home, 'other-checkout'), branch = run.gitPlan.branch;
  git(f.repo, 'switch', 'main'); git(f.repo, 'worktree', 'add', other, branch);
  const badHandoff = { cwd: other, branch, base: run.gitPlan.base, commit: git(other, 'rev-parse', 'HEAD') };
  const rejectOtherCheckout = async (target, handle, content, requestId) => {
    const published = await f.client('/api/artifacts', { schema: content.schema, content }, handle);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const response = await f.client(`/api/runs/${target.id}/executions/current/complete`, { requestId, summary: 'Prepared another checkout', artifactId: published.body.artifact.id, git: badHandoff }, handle);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const repaired = await f.wait(target.id, r => r?.execution?.retryReason === 'handoff');
    assert.equal(repaired.lastChecks.length, 1); assert.equal(repaired.lastChecks[0].id, 'git-handoff');
    assert.match(repaired.lastChecks[0].detail, /Cooperative roles share the selected checkout/);
    assert.ok(repaired.lastChecks[0].detail.includes(f.repo)); assert.ok(repaired.lastChecks[0].detail.includes(other));
    assert.equal(repaired.git, null);
  };
  await rejectOtherCheckout(run, planner, plan(), 'planner-other');
  assert.equal((await f.h.api('/api/state')).body.runs.filter(r => r.parentRunId === run.id).length, 0, 'no worker starts after a rejected handoff');
  assert.equal(git(f.repo, 'branch', '--show-current'), 'main', 'hub never switches branches');
  git(other, 'switch', '--detach'); git(f.repo, 'switch', branch);
  await f.complete(run, planner, plan());
  if (mode === 'coordinator') {
    await f.wait(run.id, r => r?.step === 'assign');
    await f.complete(run, await f.connect(run, 'coordinator'), plan([task('a', 'a.txt', [], 'worker1'), task('b', 'b.txt', [], 'worker2')]));
  }
  const workers = await f.workers(run.id), parent = await f.read(run.id);
  assert.equal(parent.git.cwd, fs.realpathSync(f.repo));
  for (const [i, worker] of workers.entries()) {
    const session = (await f.h.api(`/api/sessions/${worker.run.bindings.worker}`)).body;
    assert.ok(session.outbox.some(m => m.text.includes(`Work in the shared checkout ${f.repo} on branch ${branch}`)));
    const own = parent.collaboration.tasks.find(task => mode === 'coordinator' ? task.assignee === worker.run.parentRole : task.id === (i ? 'b' : 'a'));
    assert.equal((await f.claim(worker.handle, own.postId)).status, 200);
    await f.result(worker.handle, own.postId); await f.complete(worker.run, worker.handle);
  }
  const [verifier] = await f.workers(run.id, 'verify');
  git(f.repo, 'switch', 'main'); git(other, 'switch', branch);
  await rejectOtherCheckout(verifier.run, verifier.handle, { schema: 'review.v1', subject: 'code', verdict: 'approve', summary: 'Verified', items: [] }, 'verifier-other');
  git(other, 'switch', '--detach'); git(f.repo, 'switch', branch);
  await f.complete(verifier.run, verifier.handle);
  assert.equal((await f.wait(run.id, r => r?.status === 'done')).outcome, 'done');
});

test('board-led workers enforce dependencies and file claims, recover on restart, and verify only after all children finish', async t => {
  const f = await cooperativeFixture(t); let run = await f.start(); const planner = await f.connect(run, 'planner');
  await f.complete(run, planner, plan([task('a', 'src'), task('b', 'src/b.txt'), task('c', 'test.txt', ['a'])]));
  let ws = await f.workers(run.id); const a = ws.find(w => w.run.parentRole === 'worker1'), b = ws.find(w => w.run.parentRole === 'worker2');
  run = await f.read(run.id); const posts = Object.fromEntries(run.collaboration.tasks.map(x => [x.id, x.postId]));
  assert.equal((await f.client('/api/board', undefined, a.handle)).body.scope, `run:${run.id}`);
  assert.equal((await f.claim(b.handle, posts.c)).body.code, 'task_dependencies');
  assert.equal((await f.claim(a.handle, posts.a)).status, 200);
  assert.equal((await f.claim(b.handle, posts.b)).body.code, 'path_claimed');
  assert.equal((await f.claim(b.handle, posts.a)).body.code, 'already_claimed');
  assert.equal((await f.claim(b.handle, posts.a, { done: true })).status, 403);
  assert.equal((await f.client('/api/board', { requestId: 'extra', kind: 'task', title: 'Extra task', body: 'Unplanned work' }, a.handle)).body.code, 'managed_tasks');
  await f.restart();
  assert.equal((await f.claim(b.handle, posts.b)).body.code, 'path_claimed', 'durable claim survives restart');
  const st = (await f.h.api('/api/state')).body; assert.equal(st.runs.filter(r => r.parentRunId === run.id).length, 2, 'no duplicate children');
  await f.result(a.handle, posts.a);
  assert.equal((await f.claim(b.handle, posts.b)).status, 200); await f.result(b.handle, posts.b);
  assert.equal((await f.claim(a.handle, posts.c)).status, 200); await f.result(a.handle, posts.c);
  await f.h.hook('claude', 'a', 'UserPromptSubmit', { cwd: f.repo, prompt: 'Finish the worker turn' });
  await f.complete(a.run, a.handle);
  assert.equal((await f.read(run.id)).step, 'workers', 'done tasks do not overlap verification with a live worker');
  await f.complete(b.run, b.handle);
  const premature = await f.h.until(s => s.runs.some(r => r.parentRunId === run.id && r.collaborationStage === 'verify'), 3500);
  assert.ok(!premature.runs.some(r => r.parentRunId === run.id && r.collaborationStage === 'verify'), 'API completion alone does not let verification overlap the last worker turn');
  await f.h.hook('claude', 'a', 'Stop', { cwd: f.repo, last_assistant_message: 'Worker turn ended.' });
  const [v] = await f.workers(run.id, 'verify'); assert.equal(v.run.parentRole, 'worker1');
  assert.equal((await f.client('/api/board', undefined, a.handle)).status, 410, 'ended child handle revoked');
  await f.complete(v.run, v.handle);
  run = await f.wait(run.id, r => r?.status === 'done'); assert.equal(run.outcome, 'done');
  assert.ok(run.collaboration.tasks.every(x => x.state === 'done'));
});

test('coordinator assigns disjoint work and performs final verification; invalid assignments return for repair', async t => {
  const f = await cooperativeFixture(t); let run = await f.start('coordinator');
  const planner = await f.connect(run, 'planner'), coordinator = await f.connect(run, 'coordinator');
  await f.complete(run, planner, plan()); await f.wait(run.id, r => r?.step === 'assign');
  await f.complete(run, coordinator, plan()); await f.wait(run.id, r => r?.step === 'assign');
  await f.complete(run, coordinator, plan([task('a', 'a.txt', [], 'worker1'), task('b', 'b.txt', [], 'worker2')]));
  const ws = await f.workers(run.id); run = await f.read(run.id);
  for (const w of ws) assert.equal((await f.claim(w.handle, run.collaboration.tasks.find(t => t.assignee !== w.run.parentRole).postId)).body.code, 'task_assignment');
  for (const w of ws) {
    const own = run.collaboration.tasks.find(t => t.assignee === w.run.parentRole);
    assert.equal((await f.claim(w.handle, own.postId)).status, 200); await f.result(w.handle, own.postId); await f.complete(w.run, w.handle);
  }
  const [v] = await f.workers(run.id, 'verify'); assert.equal(v.run.parentRole, 'coordinator');
  await f.complete(v.run, v.handle); run = await f.wait(run.id, r => r?.status === 'done'); assert.equal(run.outcome, 'done');
});

test('Stop hooks alone finish mixed-runtime worker rounds and release final verification', async t => {
  const f = await cooperativeFixture(t); let run = await f.start();
  await f.complete(run, await f.connect(run, 'planner'), plan([task('a', 'a.txt'), task('b', 'b.txt', ['a'])]));
  for (const round of [1, 2]) {
    const ws = await f.workers(run.id, 'workers', round);
    run = await f.read(run.id);
    for (const w of ws) {
      const [runtime, sid] = w.run.bindings.worker.split(':');
      await f.h.hook(runtime, sid, 'UserPromptSubmit', { cwd: f.repo, prompt: `Worker round ${round}` });
    }
    const worker = ws.find(w => w.run.parentRole === (round === 1 ? 'worker1' : 'worker2'));
    const post = run.collaboration.tasks[round - 1].postId;
    assert.equal((await f.claim(worker.handle, post)).status, 200);
    await f.result(worker.handle, post);
    for (const w of ws) {
      const [runtime, sid] = w.run.bindings.worker.split(':');
      await f.h.hook(runtime, sid, 'Stop', { cwd: f.repo, last_assistant_message: `${runtime} round ${round}: claimed work verified, turn complete.` });
      await f.wait(w.run.id, r => r?.status === 'done');
    }
  }
  const [verifier] = await f.workers(run.id, 'verify', 2);
  assert.equal(verifier.run.parentRole, 'worker1');
  await f.complete(verifier.run, verifier.handle);
  run = await f.wait(run.id, r => r?.status === 'done');
  assert.ok(run.collaboration.tasks.every(t => t.state === 'done'));
});

test('unfinished tasks schedule another bounded round; no progress cannot report success', async t => {
  const f = await cooperativeFixture(t); let run = await f.start(); const p = await f.connect(run, 'planner');
  await f.complete(run, p, plan([task('a', 'a.txt'), task('b', 'b.txt', ['a'])]));
  let ws = await f.workers(run.id); run = await f.read(run.id);
  assert.equal((await f.claim(ws[0].handle, run.collaboration.tasks[0].postId)).status, 200); await f.result(ws[0].handle, run.collaboration.tasks[0].postId);
  for (const w of ws) await f.complete(w.run, w.handle);
  ws = await f.workers(run.id, 'workers', 2);
  const posts = (await f.read(run.id)).collaboration.tasks;
  assert.equal(posts.length, 2, 'task publication is idempotent across rounds');
  assert.equal((await f.claim(ws[0].handle, posts[1].postId)).status, 200);
  for (const w of ws) await f.complete(w.run, w.handle);
  run = await f.wait(run.id, r => r?.status === 'failed'); assert.match(run.collaboration.error, /no progress/);
  const board = (await f.h.api(`/api/board?scope=run:${run.id}`)).body;
  assert.equal(board.items.find(x => x.id === posts[1].postId).state, 'open', 'child binding end releases unfinished claims');
});

test('failed workers stop the parent without verification; unrelated run boards remain inaccessible', async t => {
  const f = await cooperativeFixture(t), run = await f.start(); const p = await f.connect(run, 'planner');
  await f.complete(run, p, plan()); const ws = await f.workers(run.id);
  for (const sid of ['x','y']) await f.h.hook('claude', sid, 'SessionStart', { cwd: f.repo });
  const other = (await f.h.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:x', reviewer: 'claude:y' }, params: { task: 'other' } })).body;
  assert.equal((await f.client(`/api/board?scope=run:${other.id}`, undefined, ws[0].handle)).status, 403);
  await f.h.api(`/api/runs/${ws[0].run.id}/stop`, {}); await f.complete(ws[1].run, ws[1].handle);
  const ended = await f.wait(run.id, r => r?.status === 'failed'); assert.match(ended.collaboration.error, /failed or stopped/);
  assert.equal(ended.collaboration.verifierRunId, null);
});

test('cooperative setup rejects disabled boards, message transport, separate folders and invalid round limits without runs', async t => {
  const f = await cooperativeFixture(t, { env: { AGENTHUB_BOARDS_ENABLED: '0' } });
  for (const sid of ['p','a','b']) await f.h.hook('claude', sid, 'SessionStart', { cwd: f.repo });
  const req = { flowId: 'cooperative-board', workers: [{}, {}], bindings: { planner: 'claude:p', worker1: 'claude:a', worker2: 'claude:b' }, artifacts: 'mcp', params: { task: 'Test' } };
  let r = await f.h.api('/api/runs', req); assert.match(r.body.error, /boards.*enabled/);
  await f.restart({ AGENTHUB_BOARDS_ENABLED: '1' });
  for (const change of [{ artifacts: 'message' }, { workspace: { mode: 'role-worktrees' } }, { params: { task: 'Test', maxWorkerRounds: 1.5 } }, { bindings: { ...req.bindings, worker2: 'claude:a' } }]) {
    r = await f.h.api('/api/runs', { ...req, ...change }); assert.equal(r.status, 400, JSON.stringify(r.body));
  }
  const dir = path.join(f.home, 'other'); fs.mkdirSync(dir); await f.h.hook('claude', 'b', 'UserPromptSubmit', { cwd: dir, prompt: 'go' });
  r = await f.h.api('/api/runs', req); assert.match(r.body.error, /same shared working directory/);
  assert.equal((await f.h.api('/api/state')).body.runs.length, 0);
});

test('final verification failures are repaired after workers stop', async t => {
  const f = await cooperativeFixture(t); const command = 'test -f verified.txt';
  const run = await f.start('board', { params: { task: 'Fixture', testCommand: command, maxWorkerRounds: 2 } }); const p = await f.connect(run, 'planner');
  await f.complete(run, p, plan()); const ws = await f.workers(run.id), tasks = (await f.read(run.id)).collaboration.tasks;
  for (const [i,w] of ws.entries()) { assert.equal((await f.claim(w.handle, tasks[i].postId)).status, 200); await f.result(w.handle, tasks[i].postId); await f.complete(w.run, w.handle); }
  const [v] = await f.workers(run.id, 'verify'); await f.complete(v.run, v.handle);
  const failed = await f.wait(v.run.id, r => r?.step === 'work' && r.execution?.state === 'open' && r.visits.work === 2); assert.equal(failed.lastChecks.find(c => c.id === 'tests').pass, false);
  assert.equal((await f.read(run.id)).status, 'running');
  fs.writeFileSync(path.join(f.repo, 'verified.txt'), 'verified'); await f.complete(v.run, v.handle);
  await f.wait(run.id, r => r?.status === 'done');
});

test('a blocked verifier cannot succeed just because tests pass', async t => {
  const f = await cooperativeFixture(t), run = await f.start(), p = await f.connect(run, 'planner');
  await f.complete(run, p, plan()); const ws = await f.workers(run.id), tasks = (await f.read(run.id)).collaboration.tasks;
  for (const [i,w] of ws.entries()) { await f.claim(w.handle, tasks[i].postId); await f.result(w.handle, tasks[i].postId); await f.complete(w.run, w.handle); }
  const [v] = await f.workers(run.id, 'verify');
  await f.complete(v.run, v.handle, { schema: 'review.v1', subject: 'code', verdict: 'blocked', summary: 'Acceptance criterion is not met.', items: [{ id: 'v1', severity: 'blocker', kind: 'correctness', title: 'Missing behavior', detail: 'The task still has an unresolved requirement.' }] });
  await f.wait(run.id, r => r?.status === 'failed');
  assert.equal((await f.read(v.run.id)).outcome, 'failed');
});

test('an empty final test command is a failure, not a skipped successful check', async t => {
  const f = await cooperativeFixture(t), run = await f.start('board', { params: { task: 'No command fixture', maxWorkerRounds: 1 } }), p = await f.connect(run, 'planner');
  await f.complete(run, p, plan()); const ws = await f.workers(run.id), tasks = (await f.read(run.id)).collaboration.tasks;
  for (const [i,w] of ws.entries()) { await f.claim(w.handle, tasks[i].postId); await f.result(w.handle, tasks[i].postId); await f.complete(w.run, w.handle); }
  const [v] = await f.workers(run.id, 'verify'); await f.complete(v.run, v.handle);
  const repair = await f.wait(v.run.id, r => r?.step === 'work' && r.execution?.state === 'open' && r.visits.work === 2); const check = repair.lastChecks.find(c => c.id === 'tests');
  assert.equal(check.pass, false); assert.equal(check.skipped, false); assert.match(check.detail, /verification command is required/);
  await f.h.api(`/api/runs/${run.id}/stop`, {});
  assert.equal((await f.read(v.run.id)).status, 'stopped');
});

test('round exhaustion and disabling boards on restart stop unfinished work', async t => {
  const f = await cooperativeFixture(t), run = await f.start('board', { params: { task: 'Limited rounds', testCommand: 'true', maxWorkerRounds: 1 } }), p = await f.connect(run, 'planner');
  await f.complete(run, p, plan()); const ws = await f.workers(run.id), tasks = (await f.read(run.id)).collaboration.tasks;
  await f.claim(ws[0].handle, tasks[0].postId); await f.result(ws[0].handle, tasks[0].postId);
  for (const w of ws) await f.complete(w.run, w.handle);
  assert.match((await f.wait(run.id, r => r?.status === 'failed')).collaboration.error, /round limit/);
  const next = await f.start(), p2 = await f.connect(next, 'planner'); await f.complete(next, p2, plan());
  await f.workers(next.id); await f.restart({ AGENTHUB_BOARDS_ENABLED: '0' });
  assert.match((await f.wait(next.id, r => r?.status === 'failed')).collaboration.error, /Boards were disabled/);
  assert.ok((await f.h.api('/api/state')).body.runs.filter(r => r.parentRunId === next.id).every(r => r.status === 'stopped'));
});

test('removing a planned task fails the run and stops its pool', async t => {
  const f = await cooperativeFixture(t), run = await f.start(), p = await f.connect(run, 'planner');
  await f.complete(run, p, plan()); await f.workers(run.id);
  const task = (await f.read(run.id)).collaboration.tasks[0];
  assert.equal((await f.h.api(`/api/board/${task.postId}/retract`, { reason: 'Fixture plan changed' })).status, 200);
  assert.match((await f.wait(run.id, r => r?.status === 'failed')).collaboration.error, /removed or dropped/);
  assert.ok((await f.h.api('/api/state')).body.runs.filter(r => r.parentRunId === run.id).every(r => r.status === 'stopped'));
});

test('an MCP run refuses a Claude role in plan mode before launching anything', async t => {
  const f = await cooperativeFixture(t);
  for (const sid of ['claude:a', 'codex:b']) { const [runtime, id] = sid.split(':'); await f.h.hook(runtime, id, 'SessionStart', { cwd: f.repo }); }
  const r = await f.h.api('/api/runs', { flowId: 'cooperative-board', bindings: { worker1: 'claude:a', worker2: 'codex:b' }, launch: { planner: { provider: 'claude-cli', cwd: f.repo, permissionMode: 'plan' } }, params: { task: 'Fixture task', testCommand: 'true' }, artifacts: 'mcp', workers: [{}, {}] });
  assert.equal(r.status, 400, JSON.stringify(r.body)); assert.match(r.body.error, /role planner: plan mode cannot call the AgentHub MCP tools/);
  assert.equal((await f.h.api('/api/state')).body.runs.length, 0);
});

test('worker prompts keep template syntax that a plan title, a label or an instruction contains', async t => {
  const f = await cooperativeFixture(t);
  const focus = 'Own the {{backend}} part {{#if strict}}only{{/if}}';
  const run = await f.start('board', { workers: [{ label: 'Worker {{one}}', instructions: focus }, {}] });
  const title = 'Render {{user.name}} {{#if admin}}with a badge{{/if}} in {{run.id}}';
  await f.complete(run, await f.connect(run, 'planner'), plan([{ ...task('a', 'a.txt'), title }, task('b', 'b.txt')]));
  const prompts = {};
  for (const worker of await f.workers(run.id)) {
    const session = (await f.h.api(`/api/sessions/${worker.run.bindings.worker}`)).body;
    prompts[worker.run.parentRole] = session.outbox.map(m => m.text).find(text => text.includes('Task index:')) || '';
  }
  for (const role of ['worker1', 'worker2']) assert.ok(prompts[role].includes(`: ${title}; files=a.txt`), `${role} reads the title as the planner wrote it: ${prompts[role]}`);
  assert.ok(prompts.worker1.includes('You are Worker {{one}} (worker1)'), prompts.worker1);
  assert.ok(prompts.worker1.includes(`Your focus: ${focus}`), prompts.worker1);
});
