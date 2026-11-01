// Concurrent reservation, peer isolation and durable lifecycle checks. No model or live-hub access.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../server/core/db.mjs';
import { Agents, renderDelivery } from '../../server/core/delegation.mjs';
import { Identity } from '../../server/core/identity.mjs';

function fixture(t, { maxWorkers = 3 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-concurrency-peers-'));
  const dbPath = path.join(root, 'hub/state.db');
  const inventory = { task: 'agent-concurrency-peers', root, agenthubHome: path.join(root, 'hub'), processes: [], sessions: [], agents: [], liveHubUsed: false, cleanup: 'Close fixture DB and remove this exact fixture root.' };
  const saveInventory = () => fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify(inventory));
  saveInventory();
  let seq = 0;
  const hub = { db: new Db(dbPath), sessions: {}, holds: new Map(), mailboxes: new Map(), log() {}, emit() {}, save() {}, alert() {}, resolveAlerts() {}, noteMessage() {}, releaseHold(id) { hub.holds.delete(id); },
    async deliver(sessionId, { kind, text, meta }) {
      const id = ++seq;
      hub.db.insertMessage({ id, sessionId, kind, text, meta, direction: 'in' });
      hub.sessions[sessionId].outbox.push({ id, text, deliveryId: meta.deliveryId });
      hub.agents.noteDeliveryMessage(meta.deliveryId, id);
      return 'outbox-next-prompt';
    },
  };
  const handles = new Map(), launches = [];
  const load = () => {
    hub.agents = new Agents(hub, { maxWorkers, labelThread: async () => ({ ok: true }), launch: { home: root, logDir: path.join(root, 'logs') } });
    hub.mcp = new Identity(hub, { home: path.join(root, 'hub') });
    hub.agents.launchAttempt = async (worker, attempt, options) => {
      launches.push(worker.id);
      if (f.gate) await f.gate;
      if (!hub.agents.live(worker)) return;
      worker.sessionId ||= `${worker.runtime}:session-${worker.id}`;
      worker.state = 'working';
      hub.db.updateAttempt(attempt.id, { state: 'registered', registeredAt: Date.now() });
      hub.db.saveAgent(worker);
      hub.sessions[worker.sessionId] = { id: worker.sessionId, sessionId: worker.sessionId.split(':')[1], agent: worker.runtime, agentId: worker.id, cwd: root, status: 'idle', outbox: [] };
      const token = options.prompt.match(/agenthub-enroll:[A-Za-z0-9_.-]+/)[0];
      handles.set(worker.id, hub.mcp.connect({ token, requestId: `connect-${attempt.id}` }).receipt.handle);
      inventory.sessions.push(worker.sessionId); inventory.agents.push(worker.id); saveInventory();
      return { fixtureOnly: true }; // a synthetic successful prompt receipt; no process was started
    };
  };
  const f = { root, hub, handles, launches, gate: null, get db() { return hub.db; }, get agents() { return hub.agents; },
    who(id) { return hub.mcp.resolve(handles.get(id)); },
    async spawn(coordinator, requestId, runtime = 'claude', extra = {}) { return hub.agents.spawn(f.who(coordinator.id), { requestId, runtime, cwd: root, prompt: `Assignment ${requestId}: ${'details '.repeat(70)}`, ...extra }); },
    restart() { hub.db.close(); hub.db = new Db(dbPath); load(); },
    coordinator(id = 'coordinator') {
      const a = { id: `ag-${id}`, role: 'coordinator', runtime: 'codex', ownerId: 'owner', delegatedBy: null, sessionId: `codex:${id}`, cwd: root, label: `agenthub:coordinator:${id}`, state: 'registered', createdAt: Date.now(), attemptId: `at-${id}`, history: [] };
      hub.db.tx(() => { hub.db.saveAgent(a); hub.db.insertAttempt({ id: a.attemptId, agentId: a.id, kind: 'external', launchId: `launch-${id}`, state: 'registered', reservedAt: Date.now(), registeredAt: Date.now() }); });
      hub.agents.agents.set(a.id, a);
      hub.sessions[a.sessionId] = { id: a.sessionId, sessionId: id, agent: 'codex', agentId: a.id, cwd: root, status: 'idle', outbox: [] };
      const en = hub.mcp.issueAgent(a, hub.agents.current(a));
      handles.set(a.id, hub.mcp.connect({ token: en.token, requestId: `connect-${id}` }).receipt.handle);
      inventory.agents.push(a.id); inventory.sessions.push(a.sessionId); saveInventory();
      return a;
    },
  };
  load();
  t.after(() => { hub.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return f;
}

test('parallel reservations count toward capacity immediately and retries do not spawn duplicates', async t => {
  const f = fixture(t), c = f.coordinator();
  let release; f.gate = new Promise(resolve => { release = resolve; });
  const pending = [f.spawn(c, 'one', 'claude', { name: 'API designer' }), f.spawn(c, 'two', 'codex'), f.spawn(c, 'three')];
  assert.equal(f.agents.openTasksOf(c).length, 3);
  assert.equal(f.launches.length, 3);
  const replay = await f.spawn(c, 'two');
  assert.equal(replay.replayed, true); assert.equal(f.launches.length, 3);
  await assert.rejects(f.spawn(c, 'four'), err => err.status === 409 && err.body.code === 'limit' && err.body.limit === 3);
  release(); const workers = await Promise.all(pending);
  assert.equal(workers[0].name, 'API designer');
  const status = f.agents.status(f.who(c.id));
  assert.equal(status.tasks.length, 3); assert.equal(status.limits.activeWorkers, 3); assert.ok(status.task, 'legacy singular task remains');
  await f.agents.complete(f.who(workers[1].agentId), workers[1].taskId, { requestId: 'done-two', result: 'second first' });
  assert.equal(f.agents.idleHold(f.hub.sessions[c.sessionId]), true, 'other open workers still hold coordinator');
  const fourth = await f.spawn(c, 'four'); assert.ok(fourth.agentId);
  assert.equal(f.agents.openTasksOf(c).length, 3);
});

test('a failed process launch cancels only its reservation and releases capacity', async t => {
  const f = fixture(t), c = f.coordinator();
  const [a, b] = await Promise.all([f.spawn(c, 'one'), f.spawn(c, 'two', 'codex')]);
  const fakeLaunch = f.agents.launchAttempt;
  f.agents.startProcess = async () => { throw new Error('fixture launcher rejected'); };
  f.agents.launchAttempt = Agents.prototype.launchAttempt;
  await assert.rejects(f.spawn(c, 'failed'), { code: 'launch_failed' });
  const failed = f.db.taskByRequest(c.id, 'failed');
  assert.equal(failed.state, 'cancelled'); assert.equal(f.agents.agent(failed.workerId).state, 'failed');
  for (const worker of [a, b]) {
    assert.equal(f.db.task(worker.taskId).state, 'open'); assert.equal(f.agents.agent(worker.agentId).state, 'working');
  }
  assert.equal((await f.spawn(c, 'failed')).replayed, true);
  f.agents.launchAttempt = fakeLaunch;
  assert.ok((await f.spawn(c, 'replacement')).agentId);
  assert.equal(f.agents.openTasksOf(c).length, 3);
});

test('independent out-of-order results and acknowledgements survive restart', async t => {
  const f = fixture(t), c = f.coordinator();
  const workers = await Promise.all([f.spawn(c, 'one'), f.spawn(c, 'two', 'codex'), f.spawn(c, 'three')]);
  const deliveries = [];
  for (const i of [2, 0, 1]) {
    const w = workers[i];
    deliveries.push((await f.agents.complete(f.who(w.agentId), w.taskId, { requestId: `done-${i}`, result: `result-${i}` })).receipt.deliveryId);
  }
  assert.equal(f.agents.idleHold(f.hub.sessions[c.sessionId]), false);
  assert.equal(f.db.pendingDeliveries(c.id).length, 3);
  const first = f.db.delivery(deliveries[1]);
  f.agents.acknowledge(f.who(c.id), first.id, { text: renderDelivery(first) });
  f.restart();
  const inbox = f.agents.receive(f.who(c.id));
  assert.deepEqual(new Set(inbox.items.map(d => d.id)), new Set([deliveries[0], deliveries[2]]));
  assert.equal(f.db.delivery(first.id).consumedAt > 0, true);
  for (const item of inbox.items) f.agents.acknowledge(f.who(c.id), item.id, { text: item.text });
  assert.equal(f.db.pendingDeliveries(c.id).length, 0);
  const replay = await f.agents.complete(f.who(workers[0].agentId), workers[0].taskId, { requestId: 'done-0', result: 'ignored replay' });
  assert.equal(replay.repeated, true); assert.equal(f.db.deliveriesOf(c.id).length, 3);
});

test('peer roster discovers later spawns; sibling messages keep recipient task scope and private status isolated', async t => {
  const f = fixture(t), c = f.coordinator(), other = f.coordinator('other');
  const a = await f.spawn(c, 'one', 'claude', { name: 'Planner' });
  assert.deepEqual(f.agents.peers(f.who(a.agentId)).items.map(x => x.id), [c.id, a.agentId]);
  const b = await f.spawn(c, 'two', 'codex', { name: 'Implementer' });
  const outsider = await f.spawn(other, 'outside');
  const roster = f.agents.peers(f.who(a.agentId)).items;
  assert.deepEqual(roster.map(x => x.id), [c.id, a.agentId, b.agentId]);
  assert.equal(roster[2].name, 'Implementer'); assert.equal(roster[2].runtime, 'codex'); assert.equal(roster[2].assignment, 'Implementer');
  assert.deepEqual(Object.keys(roster[2]).sort(), ['assignment', 'id', 'label', 'name', 'runtime', 'state', 'taskId', 'taskState']);
  assert.throws(() => f.agents.status(f.who(a.agentId), b.agentId), { code: 'wrong_agent' }, 'sibling message rights do not expose full status/history');
  await assert.rejects(f.agents.send(f.who(a.agentId), { requestId: 'wrong', to: outsider.agentId, text: 'No cross-assignment access' }), { code: 'wrong_agent' });
  const sent = await f.agents.send(f.who(a.agentId), { requestId: 'interface', to: b.agentId, text: 'Use interface v2' });
  const stored = f.db.delivery(sent.deliveryId);
  assert.equal(stored.taskId, b.taskId); assert.equal(stored.fromAgentId, a.agentId); assert.equal(stored.toAgentId, b.agentId);
  f.restart();
  const received = f.agents.receive(f.who(b.agentId)); assert.equal(received.items.length, 1); assert.match(received.items[0].text, /Use interface v2/);
  assert.equal(f.db.delivery(sent.deliveryId).consumedAt, null);
  await f.agents.complete(f.who(b.agentId), b.taskId, { requestId: 'complete-b', result: 'Implemented' });
  assert.equal(f.db.delivery(sent.deliveryId).consumedAt, null, 'completion never consumes an unread peer message');
  const replay = await f.agents.send(f.who(a.agentId), { requestId: 'interface', to: b.agentId, text: 'Retry after closure' });
  assert.equal(replay.deliveryId, sent.deliveryId); assert.equal(replay.replayed, true);
  await assert.rejects(f.agents.send(f.who(a.agentId), { requestId: 'late', to: b.agentId, text: 'new message' }), { code: 'task_closed' });
  await assert.rejects(f.agents.send(f.who(b.agentId), { requestId: 'late-out', to: a.agentId, text: 'new message' }), { code: 'task_closed' });
  f.agents.acknowledge(f.who(b.agentId), sent.deliveryId, { text: received.items[0].text });
  assert.ok(f.db.delivery(sent.deliveryId).consumedAt);
});

test('named peer summaries do not disclose task prompts; unnamed summaries are bounded', async t => {
  const f = fixture(t), c = f.coordinator();
  const named = await f.spawn(c, 'named', 'claude', { name: 'Parser', prompt: 'Private task details that peers do not need' });
  const prompt = `Public\n  assignment ${'detail '.repeat(60)}`;
  const unnamed = await f.spawn(c, 'unnamed', 'codex', { prompt });
  const roster = f.agents.peers(f.who(unnamed.agentId)).items;
  assert.equal(roster.find(p => p.id === named.agentId).assignment, 'Parser');
  assert.equal(JSON.stringify(roster).includes('Private task details'), false);
  assert.equal(roster.find(p => p.id === unnamed.agentId).assignment, prompt.replace(/\s+/g, ' ').slice(0, 240));
});

for (const runtime of ['claude', 'codex']) test(`coordinator and completed ${runtime} worker can follow up while sibling sends stay closed`, async t => {
  const f = fixture(t), c = f.coordinator();
  const worker = await f.spawn(c, 'finishes', runtime);
  const sibling = await f.spawn(c, 'still-working');
  await f.agents.complete(f.who(worker.agentId), worker.taskId, { requestId: 'done', result: 'Initial result' });
  const sent = await f.agents.send(f.who(c.id), { requestId: 'follow-up', to: worker.agentId, text: 'Clarify the result' });
  const reply = await f.agents.send(f.who(worker.agentId), { requestId: 'clarification', to: c.id, text: 'Additional detail' });
  for (const [recipient, delivery] of [[worker.agentId, sent], [c.id, reply]]) {
    assert.equal(f.db.delivery(delivery.deliveryId).taskId, worker.taskId);
    const item = f.agents.receive(f.who(recipient)).items.find(d => d.id === delivery.deliveryId);
    f.agents.acknowledge(f.who(recipient), delivery.deliveryId, { text: item.text });
    assert.ok(f.db.delivery(delivery.deliveryId).consumedAt);
  }
  assert.equal((await f.agents.send(f.who(c.id), { requestId: 'follow-up', to: worker.agentId, text: 'Retry' })).deliveryId, sent.deliveryId);
  assert.equal(f.db.task(worker.taskId).state, 'completed', 'follow-up does not reopen work');
  assert.equal(f.db.task(sibling.taskId).state, 'open');
  await assert.rejects(f.agents.send(f.who(worker.agentId), { requestId: 'closed-out', to: sibling.agentId, text: 'Late sibling message' }), { code: 'task_closed' });
  await assert.rejects(f.agents.send(f.who(sibling.agentId), { requestId: 'closed-in', to: worker.agentId, text: 'Late sibling message' }), { code: 'task_closed' });
  f.db.db.prepare("UPDATE agent_attempts SET kind='external' WHERE agent_id=?").run(worker.agentId);
  await f.agents.stop(worker.agentId, 'fixture stop');
  await assert.rejects(f.agents.send(f.who(c.id), { requestId: 'stopped', to: worker.agentId, text: 'Must not revive stopped worker' }), { code: 'agent_ended' });
});

test('cancel and failure affect only their worker; cancellation records dropped rather than consumed messages', async t => {
  const f = fixture(t), c = f.coordinator(), other = f.coordinator('other');
  const [a, b, d] = await Promise.all([f.spawn(c, 'one'), f.spawn(c, 'two'), f.spawn(c, 'three')]);
  const sent = await f.agents.send(f.who(b.agentId), { requestId: 'peer', to: a.agentId, text: 'pending message' });
  await assert.rejects(f.agents.cancel(f.who(other.id), a.agentId), { code: 'wrong_agent' });
  await assert.rejects(f.agents.cancel(f.who(b.agentId), a.agentId), { code: 'wrong_agent' });
  const cancelled = await f.agents.cancel(f.who(c.id), a.agentId);
  assert.equal(cancelled.already, false); assert.equal((await f.agents.cancel(f.who(c.id), a.agentId)).already, true);
  assert.equal(f.db.task(a.taskId).state, 'cancelled'); assert.equal(f.db.task(b.taskId).state, 'open'); assert.equal(f.db.task(d.taskId).state, 'open');
  assert.ok(f.db.delivery(sent.deliveryId).droppedAt); assert.equal(f.db.delivery(sent.deliveryId).consumedAt, null);
  await f.agents.failAgent(f.agents.agent(b.agentId), 'fixture launch failure');
  assert.equal(f.db.task(b.taskId).state, 'cancelled'); assert.equal(f.db.task(d.taskId).state, 'open');
  assert.equal(f.agents.agent(d.agentId).state, 'working');
  await f.agents.complete(f.who(d.agentId), d.taskId, { requestId: 'done', result: 'Still succeeded' });
  assert.equal(f.db.task(d.taskId).state, 'completed');
});

test('a worker cannot read sibling results through its coordinator status', async t => {
  const f = fixture(t), c = f.coordinator();
  const [a, b] = await Promise.all([f.spawn(c, 'one'), f.spawn(c, 'two')]);
  await f.agents.send(f.who(a.agentId), { requestId: 'own-message', to: c.id, text: 'Own progress' });
  await f.agents.complete(f.who(b.agentId), b.taskId, { requestId: 'done-b', result: 'Private sibling result' });
  const ownerView = f.agents.status(f.who(c.id));
  assert.equal(ownerView.pending, 2); assert.equal(ownerView.tasks.length, 2);
  assert.ok(ownerView.history.length); assert.ok(ownerView.attempts.length);
  const workerView = f.agents.status(f.who(a.agentId), c.id);
  assert.equal(workerView.pending, 1); assert.equal(workerView.task.id, a.taskId);
  assert.deepEqual(workerView.tasks.map(t => t.id), [a.taskId]);
  assert.deepEqual(Object.keys(workerView).sort(), ['id', 'label', 'name', 'pending', 'role', 'runtime', 'state', 'task', 'tasks']);
  const serialized = JSON.stringify(workerView);
  for (const privateValue of [b.agentId, b.taskId, 'Private sibling result', 'pendingDeliveries', 'history', 'logFile']) assert.ok(!serialized.includes(privateValue), privateValue);
  assert.throws(() => f.agents.status(f.who(a.agentId), b.agentId), { code: 'wrong_agent' });
});

test('completion racing a peer transport preserves the accepted message for explicit acknowledgement', async t => {
  const f = fixture(t), c = f.coordinator();
  const [a, b] = await Promise.all([f.spawn(c, 'one'), f.spawn(c, 'two')]);
  const deliver = f.hub.deliver;
  let release;
  const transportGate = new Promise(resolve => { release = resolve; });
  f.hub.deliver = async (...args) => { f.hub.deliver = deliver; await transportGate; return deliver(...args); };
  const sending = f.agents.send(f.who(a.agentId), { requestId: 'racing-peer', to: b.agentId, text: 'Accepted before completion' });
  const accepted = f.db.pendingDeliveries(b.agentId)[0]; assert.ok(accepted);
  await f.agents.complete(f.who(b.agentId), b.taskId, { requestId: 'done', result: 'Completed while transport pending' });
  await assert.rejects(f.agents.send(f.who(a.agentId), { requestId: 'after-close', to: b.agentId, text: 'Late' }), { code: 'task_closed' });
  release(); const sent = await sending;
  assert.equal(sent.deliveryId, accepted.id); assert.equal(f.db.delivery(accepted.id).consumedAt, null);
  const inbox = f.agents.receive(f.who(b.agentId));
  assert.equal(inbox.items[0].id, accepted.id);
  f.agents.acknowledge(f.who(b.agentId), accepted.id, { text: inbox.items[0].text });
  assert.ok(f.db.delivery(accepted.id).consumedAt);
});

test('restart resumes a completed worker to acknowledge an outstanding peer message independently', async t => {
  const f = fixture(t), c = f.coordinator();
  const [a, b] = await Promise.all([f.spawn(c, 'one'), f.spawn(c, 'two', 'codex')]);
  const sent = await f.agents.send(f.who(a.agentId), { requestId: 'before-completion', to: b.agentId, text: 'Dependency details' });
  await f.agents.complete(f.who(b.agentId), b.taskId, { requestId: 'done', result: 'Finished work' });
  const previousAttempt = f.agents.agent(b.agentId).attemptId;
  f.hub.sessions[f.agents.agent(b.agentId).sessionId].status = 'ended';
  f.restart();
  let recoveryPrompt;
  const launch = f.agents.launchAttempt;
  f.agents.launchAttempt = async (worker, attempt, options) => {
    if (worker.id === b.agentId) recoveryPrompt = options.prompt;
    return launch(worker, attempt, options);
  };
  await f.agents.reconcile('fixture unread peer message after restart');
  assert.equal(f.db.task(b.taskId).state, 'completed');
  assert.equal(f.db.task(a.taskId).state, 'open');
  const recovered = f.agents.agent(b.agentId);
  assert.notEqual(recovered.attemptId, previousAttempt);
  assert.equal(f.agents.current(recovered).kind, 'resume');
  assert.match(recoveryPrompt, /Dependency details/);
  const delivery = f.db.delivery(sent.deliveryId);
  assert.ok(delivery.attempts.some(x => x.transport === 'cli-resume-prompt'));
  assert.equal(delivery.consumedAt, null);
  f.agents.acknowledge(f.who(b.agentId), sent.deliveryId, { text: renderDelivery(delivery) });
  assert.ok(f.db.delivery(sent.deliveryId).consumedAt);
  assert.equal(f.db.pendingDeliveries(c.id).length, 1, 'acknowledging a peer message does not acknowledge the result');
});

for (const action of ['stop', 'fail']) test(`coordinator ${action} fences spawns and stops every child including completed work`, async t => {
  const f = fixture(t), c = f.coordinator();
  const workers = await Promise.all([f.spawn(c, 'one'), f.spawn(c, 'two'), f.spawn(c, 'three')]);
  await f.agents.complete(f.who(workers[0].agentId), workers[0].taskId, { requestId: 'done', result: 'First done' });
  const oldPrincipal = f.who(c.id);
  let release; const gate = new Promise(resolve => { release = resolve; });
  f.agents.terminateAttempt = async () => { await gate; return true; };
  for (const w of workers) f.db.updateAttempt(f.agents.agent(w.agentId).attemptId, { pid: 987654321 });
  const stopping = action === 'stop' ? f.agents.stop(c.id) : f.agents.failAgent(c, 'fixture failure');
  await assert.rejects(f.agents.spawn(oldPrincipal, { requestId: 'late', runtime: 'claude', prompt: 'Must not start' }));
  assert.equal(f.db.task(workers[0].taskId).state, 'completed');
  for (const w of workers.slice(1)) assert.equal(f.db.task(w.taskId).state, 'cancelled');
  release(); await stopping;
  assert.ok(workers.every(w => f.agents.agent(w.agentId).state === 'ended'));
});

test('restart completes child cleanup interrupted after the parent cancellation transaction', async t => {
  const f = fixture(t), c = f.coordinator();
  const workers = await Promise.all([f.spawn(c, 'one'), f.spawn(c, 'two')]);
  f.agents.stopChildren = async () => { throw new Error('simulated interruption'); };
  await assert.rejects(f.agents.stop(c.id), /simulated interruption/);
  assert.ok(workers.every(w => f.agents.agent(w.agentId).state === 'working'));
  f.restart();
  // No real processes were launched; mark these fixture attempts external for scoped cleanup.
  for (const w of workers) f.db.db.prepare("UPDATE agent_attempts SET kind='external' WHERE agent_id=?").run(w.agentId);
  await f.agents.reconcile('fixture restart');
  assert.ok(workers.every(w => f.agents.agent(w.agentId).state === 'ended'));
});

test('status distinguishes pending age and later follow-ups from the original completion across restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t), c = f.coordinator();
  const worker = await f.spawn(c, 'updates', 'claude', { effort: 'xhigh' });
  const sibling = await f.spawn(c, 'sibling');
  const a = f.agents.agent(worker.agentId);
  assert.equal(f.agents.publicAgent(a).oldestPendingAt, null);
  const sent = await f.agents.send(f.who(c.id), { requestId: 'hold', to: a.id, text: 'Hold before editing' });
  t.mock.timers.tick(5000);
  let status = f.agents.publicAgent(a, { detail: true });
  assert.equal(status.oldestPendingAgeMs, 5000);
  assert.equal(status.oldestPendingAt, f.db.delivery(sent.deliveryId).acceptedAt);
  await f.agents.acknowledge(f.who(a.id), sent.deliveryId, { text: renderDelivery(f.db.delivery(sent.deliveryId)) });
  assert.equal(f.agents.publicAgent(a).oldestPendingAgeMs, null);
  await f.agents.send(f.who(a.id), { requestId: 'early', to: c.id, text: 'Early report' });
  await f.agents.complete(f.who(a.id), worker.taskId, { requestId: 'done', result: 'Initial QA failed' });
  assert.equal(f.agents.publicAgent(a, { detail: true }).task.latestUpdate, null);
  t.mock.timers.tick(1000);
  await f.agents.send(f.who(c.id), { requestId: 'recheck', to: a.id, text: 'Please recheck' });
  assert.equal(f.agents.publicAgent(a, { detail: true }).task.latestUpdate, null, 'incoming instructions are not worker reports');
  const follow = await f.agents.send(f.who(a.id), { requestId: 'updated', to: c.id, text: 'Follow-up QA passed' });
  await f.agents.send(f.who(sibling.agentId), { requestId: 'other', to: c.id, text: 'Unrelated report' });
  status = f.agents.publicAgent(a, { detail: true });
  assert.equal(status.task.result, 'Initial QA failed');
  assert.deepEqual(status.task.latestUpdate, { deliveryId: follow.deliveryId, at: Date.now(), text: 'Follow-up QA passed' });
  assert.equal(f.agents.publicAgent(a).task.latestUpdate.text, undefined, 'summary omits report text');
  await f.agents.acknowledge(f.who(c.id), follow.deliveryId, { text: renderDelivery(f.db.delivery(follow.deliveryId)) });
  f.restart();
  status = f.agents.publicAgent(f.agents.agent(a.id), { detail: true });
  assert.equal(status.requestedEffort, 'xhigh');
  assert.equal(status.task.result, 'Initial QA failed');
  assert.equal(status.task.latestUpdate.text, 'Follow-up QA passed', 'acknowledgement and restart do not hide the newer report');
});

test('follow-ups use completion delivery order across timestamp ties, clock reversal, acknowledgement and restart', async t => {
  const at = Date.now(); t.mock.timers.enable({ apis: ['Date'], now: at });
  const f = fixture(t), c = f.coordinator(), worker = await f.spawn(c, 'tied-updates');
  const who = () => f.who(worker.agentId);
  const status = () => f.agents.publicAgent(f.agents.agent(worker.agentId), { detail: true }).task;
  await f.agents.send(who(), { requestId: 'before', to: c.id, text: 'Before completion' });
  const completion = await f.agents.complete(who(), worker.taskId, { requestId: 'complete', result: 'Original result' });
  assert.equal(status().latestUpdate, null);
  const first = await f.agents.send(who(), { requestId: 'after-1', to: c.id, text: 'First follow-up' });
  const second = await f.agents.send(who(), { requestId: 'after-2', to: c.id, text: 'Second follow-up' });
  assert.equal(status().completedAt, f.db.delivery(second.deliveryId).acceptedAt, 'same millisecond');
  assert.equal(status().latestUpdate.deliveryId, second.deliveryId);
  t.mock.timers.setTime(at - 1000);
  const reversed = await f.agents.send(who(), { requestId: 'after-clock-reversal', to: c.id, text: 'Newest by insertion order' });
  assert.equal(status().latestUpdate.deliveryId, reversed.deliveryId);
  await f.agents.acknowledge(f.who(c.id), reversed.deliveryId, { text: renderDelivery(f.db.delivery(reversed.deliveryId)) });
  f.restart();
  assert.equal(status().latestUpdate.deliveryId, reversed.deliveryId);
  assert.equal(status().result, 'Original result');
  const replay = await f.agents.complete(who(), worker.taskId, { requestId: 'complete', result: 'Original result' });
  assert.equal(replay.receipt.deliveryId, completion.receipt.deliveryId);
  for (const [delivery, expected] of [[reversed, second.deliveryId], [second, first.deliveryId], [first, null]]) {
    f.db.updateDelivery(delivery.deliveryId, { droppedAt: Date.now() });
    assert.equal(status().latestUpdate?.deliveryId || null, expected, 'dropped follow-ups are skipped; pre-completion messages never qualify');
  }
});
