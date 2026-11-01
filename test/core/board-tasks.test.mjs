// Durable advisory task ownership for agents and role bindings. Disposable DBs; no CLI/model/live hub.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../server/core/db.mjs';
import { Agents } from '../../server/core/delegation.mjs';
import { Identity } from '../../server/core/identity.mjs';
import { Board } from '../../server/core/board.mjs';
import { ownerKey } from '../../server/core/board-tasks.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-board-tasks-'));
  const dbPath = path.join(root, 'hub/state.db');
  const inventory = { task: 'board-task-tests', root, agenthubHome: path.join(root, 'hub'), processes: [], sessions: [], agents: [], runs: [], liveHubUsed: false, cleanup: 'Close fixture DB and remove this exact root.' };
  const record = () => fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify(inventory)); record();
  let seq = 0, request = 0;
  const handles = new Map();
  const hub = { db: new Db(dbPath), sessions: {}, runs: {}, holds: new Map(), mailboxes: new Map(), log() {}, emit() {}, save() {}, alert() {}, resolveAlerts() {}, noteMessage() {}, releaseHold(id) { this.holds.delete(id); },
    async deliver(sessionId, { kind, text, meta }) {
      const id = ++seq;
      hub.db.insertMessage({ id, sessionId, kind, text, meta, direction: 'in' });
      hub.sessions[sessionId].outbox.push({ id, text, deliveryId: meta.deliveryId });
      hub.agents.noteDeliveryMessage(meta.deliveryId, id);
      return 'outbox-next-prompt';
    },
  };
  hub.flows = { run: id => hub.runs[id], history() {}, touch: run => hub.db.saveRun(run) };
  const load = () => {
    hub.agents = new Agents(hub, { labelThread: async () => ({ ok: true }), launch: { home: root, logDir: path.join(root, 'logs') } });
    hub.mcp = new Identity(hub, { home: path.join(root, 'hub') });
    hub.board = new Board({ db: hub.db, identity: hub.mcp, agents: hub.agents, session: id => hub.sessions[id], run: id => hub.runs[id], git: { repoIdentity: async () => null } });
    hub.agents.launchAttempt = async (worker, attempt, options) => {
      worker.sessionId ||= `${worker.runtime}:session-${worker.id}`;
      worker.state = 'working';
      hub.db.updateAttempt(attempt.id, { state: 'registered', registeredAt: Date.now() }); hub.db.saveAgent(worker);
      hub.sessions[worker.sessionId] = { id: worker.sessionId, sessionId: worker.sessionId.split(':')[1], agent: worker.runtime, agentId: worker.id, cwd: root, status: 'idle', outbox: [] };
      const token = options.prompt.match(/agenthub-enroll:[A-Za-z0-9_.-]+/)[0];
      handles.set(worker.id, hub.mcp.connect({ token, requestId: `connect-${attempt.id}` }).receipt.handle);
      inventory.sessions.push(worker.sessionId); inventory.agents.push(worker.id); record();
      return { fixtureOnly: true };
    };
  };
  const f = { root, hub, handles, get db() { return hub.db; }, get board() { return hub.board; }, get agents() { return hub.agents; },
    who(id) { return hub.mcp.resolve(handles.get(id)); },
    async post(who, values = {}) { return (await hub.board.post(who, { requestId: `p${++request}`, kind: 'task', title: 'Pick up this task', body: 'Task details.', ...values })).post; },
    async spawn(coordinator, runtime = 'claude') { return hub.agents.spawn(f.who(coordinator.id), { requestId: `spawn${++request}`, runtime, cwd: root, prompt: 'Work the board until no tasks remain.' }); },
    snapshotAssignments() { return JSON.stringify(['agent_tasks', 'agent_attempts'].map(table => hub.db.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all())); },
    restart() { hub.db.close(); hub.db = new Db(dbPath); load(); },
    coordinator() {
      const id = `ag-c${++request}`;
      const a = { id, role: 'coordinator', runtime: 'codex', ownerId: 'owner', delegatedBy: null, sessionId: `codex:${id}`, cwd: root, label: `agenthub:coordinator:${id}`, state: 'registered', createdAt: Date.now(), attemptId: `at-${id}`, history: [] };
      hub.db.tx(() => { hub.db.saveAgent(a); hub.db.insertAttempt({ id: a.attemptId, agentId: id, kind: 'external', launchId: `launch-${id}`, state: 'registered', reservedAt: Date.now(), registeredAt: Date.now() }); });
      hub.agents.agents.set(id, a);
      hub.sessions[a.sessionId] = { id: a.sessionId, sessionId: id, agent: 'codex', agentId: id, cwd: root, status: 'idle', outbox: [] };
      const en = hub.mcp.issueAgent(a, hub.agents.current(a));
      handles.set(id, hub.mcp.connect({ token: en.token, requestId: `connect-${id}` }).receipt.handle);
      inventory.sessions.push(a.sessionId); inventory.agents.push(id); record(); return a;
    },
    run(id = `run${++request}`) {
      const run = { id, flowId: 'board-fixture', flow: { id: 'board-fixture' }, status: 'running', createdAt: Date.now(), bindings: {} };
      hub.runs[id] = run; hub.db.saveRun(run); inventory.runs.push(id); record(); return run;
    },
    role(run, role, sessionId = `claude:${run.id}-${role}`, at = Date.now()) {
      run.bindings[role] = sessionId; hub.db.saveRun(run); hub.db.bind(run.id, role, sessionId, { at });
      hub.sessions[sessionId] = { id: sessionId, agent: sessionId.split(':')[0], cwd: root, outbox: [] };
      return f.rotateRole(run, role);
    },
    rotateRole(run, role) {
      const en = hub.mcp.issue(run, role, { sessionId: run.bindings[role] }); hub.db.saveRun(run);
      const handle = hub.mcp.connect({ token: en.token, requestId: `connect-${++request}` }).receipt.handle;
      return hub.mcp.resolve(handle);
    },
  };
  load(); t.after(() => { hub.db.close(); fs.rmSync(root, { recursive: true, force: true }); }); return f;
}

test('workers race, replay, release and finish board tasks without changing Hub assignments', async t => {
  const f = fixture(t), c = f.coordinator();
  const a = await f.spawn(c), b = await f.spawn(c, 'codex');
  const wa = f.who(a.agentId), wb = f.who(b.agentId), baseline = f.snapshotAssignments();
  const task = await f.post(f.who(c.id));
  const race = await Promise.allSettled([wa, wb].map(w => Promise.resolve().then(() => f.board.claim(w, task.id))));
  assert.equal(race[0].status, 'fulfilled'); assert.equal(race[1].reason.code, 'already_claimed');
  assert.deepEqual(race[1].reason.body.claimOwner, { kind: 'agent', agentId: a.agentId });
  assert.equal(f.board.claim(wa, task.id).replayed, true);
  assert.throws(() => f.board.claim(wb, task.id, { release: true }), { code: 'not_holder' });
  assert.throws(() => f.board.claim(wb, task.id, { done: true }), { code: 'not_holder' });
  assert.equal(f.board.claim(wa, task.id, { release: true }).post.state, 'open');
  assert.equal(f.board.claim(wa, task.id, { release: true }).replayed, true);
  assert.equal(f.board.claim(wb, task.id).post.claimedBy, ownerKey({ kind: 'agent', agentId: b.agentId }));
  assert.equal(f.board.claim(null, task.id, { release: true }).post.claimedBy, null, 'owner may release');
  assert.throws(() => f.board.claim(null, task.id), { code: 'handle_required' });
  f.board.claim(wa, task.id);
  const done = f.board.claim(wa, task.id, { done: true }).post;
  assert.equal(done.state, 'done'); assert.deepEqual(done.doneOwner, { kind: 'agent', agentId: a.agentId }); assert.ok(done.doneAt); assert.equal(done.claimedBy, null);
  assert.equal(f.board.claim(wa, task.id, { done: true }).replayed, true);
  assert.throws(() => f.board.claim(wa, task.id), { code: 'task_closed' });
  assert.equal(f.snapshotAssignments(), baseline);
  const note = await f.post(wa, { kind: 'note' }); assert.throws(() => f.board.claim(wa, note.id), { code: 'not_task' });
  assert.throws(() => f.board.claim(wa, task.id, { release: true, done: true }), { code: 'invalid_arguments' });
});

test('a holder result completes only same-board referenced tasks, atomically with the post', async t => {
  const f = fixture(t), c = f.coordinator(), a = await f.spawn(c), b = await f.spawn(c, 'codex');
  const wa = f.who(a.agentId), wb = f.who(b.agentId), task = await f.post(f.who(c.id));
  const baseline = f.snapshotAssignments(); f.board.claim(wa, task.id);
  await f.post(wb, { kind: 'result', evidence: [{ type: 'post', id: task.id }] }); assert.equal(f.db.boardPost(task.id).state, 'claimed');
  const run = f.run(), role = f.role(run, 'reviewer'), other = await f.post(role); f.board.claim(role, other.id);
  await f.post(wa, { kind: 'result', evidence: [{ type: 'post', id: other.id }] }); assert.equal(f.db.boardPost(other.id).state, 'claimed');
  const originalConfirmation = f.db.insertBoardConfirmation;
  f.board.git = { repoIdentity: async () => ({ root: f.root, main: f.root }), remoteOf: async () => null, headOf: async () => ({ commit: 'abc', branch: 'main' }) };
  f.db.insertBoardConfirmation = () => { throw new Error('fixture write failure after task completion'); };
  await assert.rejects(f.post(wa, { kind: 'result', evidence: [{ type: 'post', id: task.id }] }), /fixture write failure/);
  assert.equal(f.db.boardPost(task.id).state, 'claimed', 'result rollback restores its task');
  f.db.insertBoardConfirmation = originalConfirmation;
  const result = await f.post(wa, { kind: 'result', evidence: [{ type: 'post', id: task.id }, { type: 'post', id: task.id }] });
  const done = f.db.boardPost(task.id); assert.equal(done.state, 'done'); assert.equal(done.doneBy, ownerKey({ kind: 'agent', agentId: a.agentId }));
  assert.equal(f.db.boardPost(result.id).kind, 'result'); assert.equal(f.snapshotAssignments(), baseline);
});

test('role claims survive handle rotation and restart without an agent record', async t => {
  const f = fixture(t), run = f.run(), one = f.role(run, 'implementer', 'claude:shared-session', 100), two = f.role(run, 'reviewer', 'codex:review', 200);
  const task = await f.post(one);
  const race = await Promise.allSettled([one, two].map(w => Promise.resolve().then(() => f.board.claim(w, task.id))));
  assert.equal(race[0].status, 'fulfilled'); assert.equal(race[1].reason.code, 'already_claimed');
  const expected = { kind: 'role', runId: run.id, role: 'implementer', sessionId: 'claude:shared-session', boundAt: 100 };
  assert.deepEqual((await f.board.get(one, task.id)).claimOwner, expected);
  assert.equal((await f.board.list(one)).items.find(p => p.id === task.id).claimedBy, ownerKey(expected));
  assert.throws(() => f.board.claim(two, task.id, { done: true }), { code: 'not_holder' });
  assert.throws(() => f.board.claim(two, task.id, { release: true }), { code: 'not_holder' });
  const fresh = f.rotateRole(run, 'implementer');
  assert.throws(() => f.board.claim(one, task.id, { done: true }), { code: 'handle_revoked' });
  assert.equal(f.board.claim(fresh, task.id).replayed, true);
  f.restart(); assert.equal(f.board.claim(fresh, task.id).replayed, true);
  await f.post(fresh, { kind: 'result', evidence: [{ type: 'post', id: task.id }] });
  assert.deepEqual(f.db.boardPost(task.id).doneOwner, expected);
});

test('all role unbind paths release only exact bindings and share their transaction', async t => {
  const f = fixture(t), run = f.run(), another = f.run();
  const one = f.role(run, 'implementer', 'claude:one', 100), two = f.role(run, 'reviewer', 'claude:two', 200), elsewhere = f.role(another, 'implementer', 'claude:one', 300);
  const a = await f.post(one), b = await f.post(two), c = await f.post(elsewhere);
  f.board.claim(one, a.id); f.board.claim(two, b.id); f.board.claim(elsewhere, c.id);
  assert.throws(() => f.db.tx(() => { f.db.unbindRole(run.id, 'implementer', 400); throw new Error('abort unbind'); }), /abort unbind/);
  assert.equal(f.db.boardPost(a.id).state, 'claimed'); assert.equal(f.db.runSessions(run.id)[0].unboundAt, null);
  f.db.unbindRole(run.id, 'implementer', 400);
  assert.equal(f.db.boardPost(a.id).state, 'open'); assert.equal(f.db.boardPost(b.id).state, 'claimed'); assert.equal(f.db.boardPost(c.id).state, 'claimed');
  const rebound = f.role(run, 'implementer', 'claude:one', 500); f.board.claim(rebound, a.id);
  assert.equal(f.db.boardPost(a.id).claimOwner.boundAt, 500);
  f.restart(); f.db.unbind(run.id, 'claude:one', 600);
  assert.equal(f.db.boardPost(a.id).state, 'open'); assert.equal(f.db.boardPost(b.id).state, 'claimed'); assert.equal(f.db.boardPost(c.id).state, 'claimed');
  f.db.unbindRun(run.id, 700); assert.equal(f.db.boardPost(b.id).state, 'open'); assert.equal(f.db.boardPost(c.id).state, 'claimed');
});

test('stale binding claims are persisted open before a new binding can claim; closed views clear holders', async t => {
  const f = fixture(t), run = f.run(), old = f.role(run, 'implementer', 'claude:same', 100), task = await f.post(old);
  f.board.claim(old, task.id);
  // Simulate historical data from before the lifecycle release hook, then bind the same session again.
  f.db.q.unbindRole.run(200, run.id, 'implementer');
  const replacement = f.role(run, 'implementer', 'claude:same', 300);
  f.restart(); assert.equal((await f.board.get(replacement, task.id)).state, 'open');
  assert.equal(f.db.boardPost(task.id).claimedBy, null);
  assert.equal(f.board.claim(replacement, task.id).post.claimOwner.boundAt, 300);
  const originalSeq = task.seq;
  f.db.tx(() => { run.status = 'stopped'; f.db.saveRun(run); f.hub.mcp.revoke(run, null, 'stopped'); f.db.unbindRun(run.id, 400); });
  const page = await f.board.list(null, { scope: `run:${run.id}` });
  assert.ok(page.closed); assert.equal(page.items[0].state, 'open'); assert.equal(page.items[0].claimedBy, null); assert.equal(page.items[0].seq, originalSeq);
  assert.throws(() => f.board.claim(replacement, task.id), { code: 'run_ended' });
  assert.throws(() => f.board.claim(null, task.id, { release: true }), { code: 'board_closed' });
});

test('stop, cancel and failure release only the terminated agent claims in the same transaction', async t => {
  const f = fixture(t), c = f.coordinator(), workers = await Promise.all([f.spawn(c), f.spawn(c, 'codex'), f.spawn(c)]);
  const tasks = [];
  for (const w of workers) { const task = await f.post(f.who(c.id)); f.board.claim(f.who(w.agentId), task.id); tasks.push(task); }
  // A later write failure must roll back agent termination and board release together.
  const save = f.agents.save;
  f.agents.save = () => { throw new Error('abort stop'); };
  await assert.rejects(f.agents.stop(workers[0].agentId), /abort stop/);
  assert.equal(f.db.boardPost(tasks[0].id).state, 'claimed'); assert.equal(f.agents.agent(workers[0].agentId).state, 'working');
  f.agents.save = save;
  await f.agents.stop(workers[0].agentId); assert.equal(f.db.boardPost(tasks[0].id).state, 'open'); assert.equal(f.db.boardPost(tasks[1].id).state, 'claimed');
  await f.agents.cancel(f.who(c.id), workers[1].agentId); assert.equal(f.db.boardPost(tasks[1].id).state, 'open'); assert.equal(f.db.boardPost(tasks[2].id).state, 'claimed');
  await f.agents.failAgent(f.agents.agent(workers[2].agentId), 'fixture failure'); assert.equal(f.db.boardPost(tasks[2].id).state, 'open');
});

test('coordinator shutdown and orphan cleanup after restart release every child claim', async t => {
  const f = fixture(t), c = f.coordinator(), a = await f.spawn(c), b = await f.spawn(c, 'codex');
  const first = await f.post(f.who(c.id)), second = await f.post(f.who(c.id));
  f.board.claim(f.who(a.agentId), first.id); f.board.claim(f.who(b.agentId), second.id);
  await f.agents.stop(c.id); assert.equal(f.db.boardPost(first.id).state, 'open'); assert.equal(f.db.boardPost(second.id).state, 'open');
  const page = await f.board.list(null, { scope: `tree:${c.id}` }); assert.ok(page.closed); assert.ok(page.items.every(p => p.claimedBy == null));
  const other = f.coordinator(), orphan = await f.spawn(other), task = await f.post(f.who(other.id)); f.board.claim(f.who(orphan.agentId), task.id);
  // Model the crash between fencing a parent and stopping its children.
  other.state = 'ended'; f.db.saveAgent(other); f.restart(); await f.agents.reconcile('fixture restart');
  assert.equal(f.agents.agent(orphan.agentId).state, 'ended'); assert.equal(f.db.boardPost(task.id).state, 'open');
});

test('open assignments retain claims across exit/resume but final worker exit releases them', async t => {
  const f = fixture(t), c = f.coordinator(), w = await f.spawn(c), task = await f.post(f.who(c.id));
  const old = f.who(w.agentId), agent = f.agents.agent(w.agentId); f.board.claim(old, task.id);
  f.agents.settleExit(agent, f.agents.current(agent), { code: 0 }); assert.equal(agent.state, 'idle'); assert.equal(f.db.boardPost(task.id).state, 'claimed');
  const next = { id: 'at-recovery', agentId: agent.id, kind: 'resume', launchId: 'fixture-recovery', state: 'registered', reservedAt: Date.now(), registeredAt: Date.now() };
  f.db.tx(() => { f.hub.mcp.revokeAgent(agent, 'resumed'); f.db.insertAttempt(next); agent.attemptId = next.id; agent.state = 'working'; f.db.saveAgent(agent); });
  const en = f.hub.mcp.issueAgent(agent, next), handle = f.hub.mcp.connect({ token: en.token, requestId: 'connect-recovery' }).receipt.handle;
  const fresh = f.hub.mcp.resolve(handle);
  assert.throws(() => f.board.claim(old, task.id, { done: true }), { code: 'attempt_superseded' });
  assert.equal(f.board.claim(fresh, task.id).replayed, true);
  await f.agents.complete(fresh, w.taskId, { requestId: 'complete', result: 'Fixture complete' });
  f.agents.settleExit(agent, next, { code: 0 }); assert.equal(agent.state, 'ended'); assert.equal(f.db.boardPost(task.id).state, 'open');
});
