import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startCodeHub as startHub } from '../code-fixture.mjs';
import { execFileSync } from 'node:child_process';
import { makeRepo, sleep } from '../helpers.mjs';

export const plan = (steps = [task('a', 'a.txt'), task('b', 'b.txt')]) => ({ schema: 'collaboration-plan.v1', title: 'Shared implementation', goal: 'Implement and test the shared task.', steps, verification: ['Check every task and run the final tests.'] });
export const task = (id, file, dependsOn = [], assignee) => ({ id, title: `Implement ${id}`, files: [{ path: file, change: 'Implement this part' }], details: 'Make the required change.', verify: 'Check the resulting file.', dependsOn, ...(assignee ? { assignee } : {}) });

export async function cooperativeFixture(t, { env = {}, mcp = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cooperative-flow-'));
  const credential = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.join(home, 'hub', 'mcp'), { recursive: true });
  if (mcp) fs.writeFileSync(path.join(home, 'hub', 'mcp', 'client.token'), credential, { mode: 0o600 });
  const repo = makeRepo(path.join(home, 'repo'));
  let h = await startHub({ home, env });
  fs.writeFileSync(path.join(home, 'inventory.json'), JSON.stringify({ task: 'cooperative-flow-tests', home, repo, ownedPids: [h.child.pid], liveHubUsed: false, cleanup: 'Stop fixture hub and remove this exact home; test teardown does both.' }));
  t.after(async () => { await h.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  let seq = 0;
  const client = async (url, body, handle) => {
    const r = await fetch(h.base + url, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', ...(handle ? { 'x-agenthub-session': handle } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json() };
  };
  const read = async id => (await h.api(`/api/runs/${id}`)).body;
  const wait = async (id, predicate, timeout = 10000) => {
    const state = await h.until(s => predicate(s.runs.find(r => r.id === id)), timeout);
    const r = state.runs.find(r => r.id === id); assert.ok(predicate(r), JSON.stringify(r) + '\n' + h.log()); return r;
  };
  const start = async (mode = 'board', extra = {}) => {
    const bindings = { planner: 'claude:p', ...(mode === 'coordinator' ? { coordinator: 'codex:c' } : {}), worker1: 'claude:a', worker2: 'codex:b' };
    for (const sid of Object.values(bindings)) { const [runtime, id] = sid.split(':'); await h.hook(runtime, id, 'SessionStart', { cwd: repo }); }
    const r = await h.api('/api/runs', { flowId: `cooperative-${mode}`, bindings, params: { task: 'Fixture task', testCommand: 'true', maxWorkerRounds: 4 }, artifacts: 'mcp', workers: [{}, {}], ...extra });
    assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body;
  };
  const connect = async (run, role) => {
    const sid = run.bindings[role];
    let box, token;
    for (let i = 0; i < 100 && !token; i++) {
      box = (await h.api(`/api/sessions/${sid}`)).body.outbox;
      token = box.filter(m => m.runId === run.id && m.type === 'enroll').map(m => m.text).join('\n').match(/agenthub-enroll:[A-Za-z0-9_.-]+/g)?.at(-1);
      if (!token) await sleep(50);
    }
    assert.ok(token, `Enrollment for ${run.id}/${role}: ${JSON.stringify(box)}\n${h.log()}`);
    const c = await client('/api/mcp/connect', { token, requestId: `connect-${++seq}` }); assert.equal(c.status, 200, JSON.stringify(c.body));
    const handle = c.body.handle;
    const p = await client('/api/mcp/probe', {}, handle); assert.equal(p.status, 200, JSON.stringify(p.body));
    return handle;
  };
  const complete = async (run, handle, content, summary = 'Work complete with verification evidence.') => {
    if (!content && run.flowId === 'cooperative-verifier') content = { schema: 'review.v1', subject: 'code', verdict: 'approve', summary, items: [], notes: null };
    let artifactId;
    if (content) { const pub = await client('/api/artifacts', { schema: content.schema, content }, handle); assert.equal(pub.status, 201, JSON.stringify(pub.body)); artifactId = pub.body.artifact.id; }
    const latest = await read(run.id);
    const step = latest.flow.steps.find(s => s.id === latest.step);
    if (['commit','prepare'].includes(step?.git) && execFileSync('git', ['branch','--show-current'], { cwd: latest.gitPlan.cwd, encoding: 'utf8' }).trim() !== latest.gitPlan.branch) execFileSync('git', ['switch','-c',latest.gitPlan.branch,latest.gitPlan.base], { cwd: latest.gitPlan.cwd, stdio: 'pipe' });
    const git = ['commit','prepare'].includes(step?.git) ? { cwd: latest.gitPlan.cwd, branch: latest.gitPlan.branch, base: latest.gitPlan.base, commit: execFileSync('git', ['rev-parse','HEAD'], { cwd: latest.gitPlan.cwd, encoding: 'utf8' }).trim() } : null;
    let c; const body = { requestId: `complete-${++seq}`, summary, ...(git ? { git } : {}), ...(artifactId ? { artifactId } : {}) };
    for (let i = 0; i < 100; i++) {
      c = await client(`/api/runs/${run.id}/executions/current/complete`, body, handle);
      if (c.body.code !== 'busy') break;
      await sleep(50);
    }
    assert.equal(c.status, 200, JSON.stringify(c.body)); return c.body;
  };
  const workers = async (id, stage = 'workers', round = 1) => {
    const count = stage === 'verify' ? 1 : 2;
    const found = s => s.runs.filter(r => r.parentRunId === id && r.collaborationStage === stage && r.collaborationRound === round);
    const state = await h.until(s => found(s).length === count && found(s).every(r => r.enrollment?.worker?.state === 'issued'), 10000);
    const children = found(state); assert.equal(children.length, count, h.log());
    return Promise.all(children.map(async r => ({ run: r, handle: await connect(r, 'worker') })));
  };
  const claim = (handle, postId, body = {}) => client(`/api/board/${postId}/claim`, body, handle);
  const result = async (handle, postId) => {
    const r = await client('/api/board', { requestId: `result-${++seq}`, kind: 'result', title: 'Task verified', body: 'Implemented the task and verified its output.', evidence: [{ type: 'post', id: postId }] }, handle);
    assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body;
  };
  return { get h() { return h; }, home, repo, client, start, read, wait, connect, complete, workers, claim, result,
    async restart(extraEnv = {}) { await h.stop(); h = await startHub({ home, env: { ...env, ...extraEnv } }); } };
}
