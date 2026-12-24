// Delivery regressions for the production port: atomic completion, acknowledgement
// versus cancellation, and stale session outboxes across restart. No model access.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../server/core/db.mjs';
import { Agents, renderDelivery } from '../../server/core/delegation.mjs';
import { startHub } from '../helpers.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-delivery-regression-'));
  const inventory = { task: 'agent-delivery-regression', root, paths: ['hub/', 'HOME/', 'inventory.json'], processes: [], sessions: ['claude:coordinator', 'codex:worker'], liveHubUsed: false, cleanup: 'Stop the recorded test hub, close the fixture DB, and remove this exact root.' };
  const inventoryFile = path.join(root, 'inventory.json');
  const saveInventory = () => fs.writeFileSync(inventoryFile, JSON.stringify(inventory, null, 2));
  saveInventory();
  const db = new Db(path.join(root, 'hub', 'state.db'));
  const timestamp = Date.now();
  const record = (id, runtime, role, delegatedBy) => ({ id, runtime, role, ownerId: 'owner', delegatedBy, sessionId: `${runtime}:${role === 'coordinator' ? 'coordinator' : 'worker'}`, cwd: root, model: null, label: `agenthub:${role}:${id}`, state: 'registered', createdAt: timestamp, attemptId: `at-${id}`, history: [] });
  const coordinator = record('ag-coordinator', 'claude', 'coordinator', null);
  const worker = record('ag-worker', 'codex', 'worker', coordinator.id);
  const task = { id: 'task-one', workerId: worker.id, coordinatorId: coordinator.id, requestId: 'spawn-one', prompt: 'fixture work', state: 'open', createdAt: timestamp };
  db.tx(() => {
    for (const a of [coordinator, worker]) {
      db.saveAgent(a);
      db.insertAttempt({ id: a.attemptId, agentId: a.id, kind: 'external', launchId: `launch-${a.id}`, state: 'registered', reservedAt: timestamp, startedAt: timestamp, registeredAt: timestamp });
    }
    db.insertTask(task);
  });
  let seq = 0;
  const hub = {
    db, sessions: Object.fromEntries([coordinator, worker].map(a => [a.sessionId, { id: a.sessionId, sessionId: a.sessionId.split(':')[1], agent: a.runtime, agentId: a.id, cwd: root, status: 'idle', createdAt: timestamp, lastEventAt: timestamp, outbox: [], messages: [] }])),
    holds: new Map(), mailboxes: new Map(), mcp: { revalidate: who => who, revokeAgent() {} },
    log() {}, emit() {}, save() {}, resolveAlerts() {}, releaseHold() {}, noteMessage() {},
    async deliver(sessionId, { kind, text, meta }) {
      const id = ++seq;
      db.insertMessage({ id, sessionId, kind, text, meta, direction: 'in' });
      hub.sessions[sessionId].outbox.push({ id, text, deliveryId: meta.deliveryId, transport: 'outbox-next-prompt' });
      hub.agents.noteDeliveryMessage(meta.deliveryId, id);
      return 'outbox-next-prompt';
    },
  };
  const agents = new Agents(hub, { labelThread: async () => ({ ok: true }), launch: { home: root, logDir: path.join(root, 'logs') } }); hub.agents = agents;
  const f = { root, db, hub, agents, task, inventory, saveInventory, get seq() { return seq; }, H: null };
  f.coordinator = agents.agent(coordinator.id); f.worker = agents.agent(worker.id);
  f.who = a => ({ agent: a, agentId: a.id, attemptId: a.attemptId, sessionId: a.sessionId });
  t.after(async () => { if (f.H) { await f.H.stop(); inventory.processes.forEach(p => { p.exited = true; }); saveInventory(); } db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return f;
}

test('completion and its result delivery roll back together if either write fails', async t => {
  const f = fixture(t);
  const recovery = { attempts: 2, blocked: true, reason: 'fixture recovery limit' };
  f.coordinator.recovery = { ...recovery };
  let resolved = 0; f.hub.resolveAlerts = () => { resolved++; };
  f.db.tx(() => f.db.saveAgent(f.coordinator));
  for (const [trigger, sql] of [
    ['reject_delivery', "CREATE TRIGGER reject_delivery BEFORE INSERT ON agent_deliveries BEGIN SELECT RAISE(ABORT, 'fixture delivery write failed'); END"],
    ['reject_completion', "CREATE TRIGGER reject_completion BEFORE UPDATE ON agent_tasks WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'fixture completion write failed'); END"],
  ]) {
    f.db.db.exec(sql);
    await assert.rejects(f.agents.complete(f.who(f.worker), f.task.id, { requestId: 'complete-one', result: 'RESULT' }), /fixture .* write failed/);
    assert.equal(f.db.task(f.task.id).state, 'open');
    assert.equal(f.db.task(f.task.id).completionRequestId, null);
    assert.equal(f.db.deliveriesOf(f.coordinator.id).length, 0);
    assert.deepEqual(f.coordinator.recovery, recovery);
    assert.deepEqual(f.coordinator.history, []);
    assert.deepEqual(f.worker.history, []);
    assert.equal(resolved, 0, 'a rolled-back completion cannot resolve a recovery alert');
    f.db.db.exec(`DROP TRIGGER ${trigger}`);
  }
  const completed = await f.agents.complete(f.who(f.worker), f.task.id, { requestId: 'complete-one', result: 'RESULT' });
  assert.equal(f.db.task(f.task.id).state, 'completed');
  assert.equal(f.db.pendingDeliveries(f.coordinator.id).length, 1);
  assert.ok(completed.receipt.deliveryId);
});

test('a completion waiting on dispatch cannot release a replacement attempt hold', async t => {
  const f = fixture(t);
  let finish, releases = 0;
  f.hub.deliver = () => new Promise(resolve => { finish = resolve; });
  f.hub.releaseHold = () => { releases++; };
  const completing = f.agents.complete(f.who(f.worker), f.task.id, { requestId: 'complete-one', result: 'RESULT' });
  f.worker.attemptId = 'replacement';
  f.hub.holds.set(f.worker.sessionId, { attemptId: 'replacement' });
  finish('codex-queue');
  await completing;
  assert.equal(releases, 0);
});

test('a transport failure after completion leaves one durable result and a replayable receipt', async t => {
  const f = fixture(t);
  f.hub.deliver = async () => { throw new Error('fixture transport disconnected'); };
  await assert.rejects(f.agents.complete(f.who(f.worker), f.task.id, { requestId: 'complete-one', result: 'RESULT' }), /transport disconnected/);
  const delivery = f.db.pendingDeliveries(f.coordinator.id)[0];
  assert.equal(delivery.text, 'RESULT');
  assert.equal(f.db.task(f.task.id).state, 'completed');
  const restarted = new Agents(f.hub, { labelThread: async () => ({ ok: true }) });
  const receipt = await restarted.complete(f.who(restarted.agent(f.worker.id)), f.task.id, { requestId: 'complete-one', result: 'RESULT' });
  assert.equal(receipt.repeated, true);
  assert.equal(receipt.receipt.deliveryId, delivery.id);
  assert.equal(f.db.deliveriesOf(f.coordinator.id).length, 1);
});

test('new deliveries do not clear an unresolved launch ownership fence', async t => {
  const f = fixture(t);
  const recovery = { blocked: true, launchAttemptId: 'unknown-launch', attempts: 1, reason: 'receipt missing' };
  f.coordinator.recovery = { ...recovery };
  let alertsResolved = 0; f.hub.resolveAlerts = () => { alertsResolved++; };
  await f.agents.send(f.who(f.worker), { requestId: 'message-one', to: f.coordinator.id, text: 'MORE_WORK' });
  assert.deepEqual(f.coordinator.recovery, recovery);
  assert.deepEqual(f.db.agent(f.coordinator.id).recovery, recovery);
  assert.equal(alertsResolved, 0);
});

test('resume records injection only after a successful current process receipt', async t => {
  for (const outcome of ['success', 'missing-binary', 'receipt-failed', 'acknowledged', 'dropped', 'superseded']) await t.test(outcome, async t => {
    const f = fixture(t);
    f.coordinator.spec = { agent: 'claude', permissionMode: 'dontAsk', cwd: f.root };
    f.hub.mcp.issueAgent = () => ({ token: 'agenthub-enroll:fixture', expiresAt: Date.now() + 60_000 });
    f.agents.terminateAttempt = async () => true; // no process is created by this deterministic fixture
    const sent = await f.agents.send(f.who(f.worker), { requestId: 'to-resume', to: f.coordinator.id, text: 'PENDING' });
    const pending = f.db.pendingDeliveries(f.coordinator.id);
    const submitted = { pid: 123456, logFile: path.join(f.root, 'fixture-only.log'), command: 'fixture-only; no real process' };
    let atReceipt, settled;
    f.agents.startProcess = async (_cmd, options) => {
      atReceipt = f.db.delivery(sent.deliveryId);
      assert.equal(atReceipt.injectedAt, null, 'reservation alone is never injection');
      assert.equal(atReceipt.attempts.some(x => x.transport === 'cli-resume-prompt'), false);
      if (outcome === 'missing-binary') throw new Error('fixture missing executable');
      options.onSpawn(submitted);
      if (outcome === 'receipt-failed') throw new Error('fixture receipt failed');
      if (outcome === 'acknowledged') f.agents.acknowledge(f.who(f.coordinator), sent.deliveryId, { text: renderDelivery(atReceipt) });
      if (outcome === 'dropped') f.db.tx(() => f.db.updateDelivery(sent.deliveryId, { droppedAt: Date.now() }));
      if (outcome === 'acknowledged' || outcome === 'dropped') settled = f.db.delivery(sent.deliveryId);
      if (outcome === 'superseded') {
        f.db.tx(() => {
          f.db.insertAttempt({ id: 'replacement', agentId: f.coordinator.id, kind: 'resume', launchId: 'replacement-launch', state: 'reserved', reservedAt: Date.now() });
          f.coordinator.attemptId = 'replacement'; f.db.saveAgent(f.coordinator);
        });
      }
      return submitted;
    };
    await f.agents.resume(f.coordinator, pending);
    const delivery = f.db.delivery(sent.deliveryId);
    const injections = delivery.attempts.filter(x => x.transport === 'cli-resume-prompt');
    if (outcome === 'success') {
      assert.ok(delivery.injectedAt >= delivery.acceptedAt);
      assert.equal(injections.length, 1);
      assert.equal(injections[0].attemptId, f.coordinator.attemptId);
      assert.equal(delivery.consumedAt, null);
    } else {
      assert.equal(injections.length, 0);
      if (settled) assert.deepEqual(delivery, settled, 'post-launch accounting cannot mutate a settled delivery');
      else { assert.equal(delivery.injectedAt, null); assert.equal(delivery.consumedAt, null); assert.equal(f.agents.publicDelivery(delivery).state, 'accepted'); }
    }
  });
});

test('reading then acknowledging prunes queued copies without consuming any other delivery', async t => {
  const f = fixture(t);
  const first = await f.agents.send(f.who(f.worker), { requestId: 'first', to: f.coordinator.id, text: 'FIRST' });
  const second = await f.agents.send(f.who(f.worker), { requestId: 'second', to: f.coordinator.id, text: 'SECOND' });
  const inbox = f.agents.receive(f.who(f.coordinator));
  assert.equal(f.hub.sessions[f.coordinator.sessionId].outbox.length, 2);
  f.agents.acknowledge(f.who(f.coordinator), first.deliveryId, { text: inbox.items.find(x => x.id === first.deliveryId).text });
  assert.deepEqual(f.hub.sessions[f.coordinator.sessionId].outbox.map(x => x.deliveryId), [second.deliveryId]);
  assert.equal(f.db.delivery(first.deliveryId).consumedAt > 0, true);
  assert.equal(f.db.delivery(second.deliveryId).consumedAt, null);
  assert.equal(f.agents.acknowledge(f.who(f.coordinator), first.deliveryId, { text: inbox.items.find(x => x.id === first.deliveryId).text }).replayed, true);
});

test('owner stop drops pending deliveries without claiming acknowledgement or replaying them', async t => {
  const f = fixture(t);
  const sent = await f.agents.send(f.who(f.coordinator), { requestId: 'first', to: f.worker.id, text: 'FIRST' });
  await f.agents.stop(f.worker.id);
  const d = f.db.delivery(sent.deliveryId);
  assert.equal(d.consumedAt, null);
  assert.ok(d.droppedAt);
  assert.equal(f.agents.publicDelivery(d).state, 'dropped');
  assert.equal(f.agents.deliveryReceipt(d).state, 'dropped');
  assert.deepEqual(f.db.pendingDeliveries(f.worker.id), []);
  assert.equal(f.db.agentsWithPendingDeliveries().includes(f.worker.id), false);
  assert.equal(f.hub.sessions[f.worker.sessionId].outbox.length, 0);
  assert.throws(() => f.agents.acknowledge(f.who(f.worker), d.id, { text: renderDelivery(d) }), { code: 'delivery_dropped' });
  assert.equal(f.db.delivery(d.id).consumedAt, null);
  assert.equal(await f.agents.dispatch(d), null);
});

test('owner stop preserves an unconfirmed process attempt and its recovery alert', async t => {
  const f = fixture(t), alerts = [];
  f.db.tx(() => {
    f.db.insertAttempt({ id: 'managed', agentId: f.worker.id, kind: 'launch', launchId: 'managed-launch', pid: 123456, state: 'launching', reservedAt: Date.now(), startedAt: Date.now() });
    f.worker.attemptId = 'managed'; f.db.saveAgent(f.worker);
  });
  f.agents.terminateAttempt = async () => false;
  f.hub.alert = alert => alerts.push(alert);
  f.hub.resolveAlerts = pred => { for (const alert of alerts) if (pred(alert)) alert.resolved = true; };
  await f.agents.stop(f.worker.id);
  assert.equal(f.db.attempt('managed').state, 'launching');
  assert.equal(f.worker.state, 'ended');
  assert.equal(f.worker.recovery.blocked, true);
  assert.equal(alerts.some(a => a.key === `agent-recovery:${f.worker.id}` && !a.resolved), true);
});

test('a pending Codex queue entry keeps a peer delivery from being sent again on reconciliation', async t => {
  const f = fixture(t);
  const d = f.agents.newDelivery({ from: f.coordinator, to: f.worker, task: f.task, kind: 'message', text: 'SENT_ONCE' });
  f.db.tx(() => f.agents.acceptDelivery(d, f.worker));
  const s = f.hub.sessions[f.worker.sessionId];
  const receipt = { items: [{ id: 8, deliveryId: d.id }] };
  s.codexQueued = [receipt];
  for (const state of ['submitting', 'queued', 'uncertain']) {
    receipt.state = state;
    await f.agents.flushPending(f.worker);
    assert.deepEqual(s.outbox, [], state);
    assert.equal(f.db.delivery(d.id).injectedAt, null);
  }
  // An unrelated entry must not suppress a different peer delivery.
  const other = f.agents.newDelivery({ from: f.coordinator, to: f.worker, task: f.task, kind: 'message', text: 'SECOND' });
  f.db.tx(() => f.agents.acceptDelivery(other, f.worker));
  await f.agents.flushPending(f.worker);
  assert.deepEqual(s.outbox.map(item => item.deliveryId), [other.id]);
  receipt.state = 'started';
  f.agents.injected(d.id, 'codex-queue');
  await f.agents.flushPending(f.worker);
  assert.deepEqual(s.outbox.map(item => item.deliveryId), [other.id]);
  assert.equal(f.db.delivery(d.id).attempts.length, 1);
});

test('concurrent delivery dispatch and reconciliation share one transport operation', async t => {
  const f = fixture(t);
  const d = f.agents.newDelivery({ from: f.worker, to: f.coordinator, task: f.task, kind: 'message', text: 'ONCE' });
  f.db.tx(() => f.agents.acceptDelivery(d, f.coordinator));
  let calls = 0, finish;
  f.hub.deliver = () => { calls++; return new Promise(resolve => { finish = resolve; }); };
  const one = f.agents.dispatch(d), two = f.agents.dispatch(d);
  assert.equal(calls, 1);
  finish('codex-queue');
  assert.deepEqual(await Promise.all([one, two]), ['codex-queue', 'codex-queue']);
  assert.equal(f.agents.dispatching.size, 0);
});

test('a hub restart does not inject stale outbox copies of consumed or dropped deliveries', async t => {
  const f = fixture(t);
  const first = await f.agents.send(f.who(f.worker), { requestId: 'first', to: f.coordinator.id, text: 'CONSUMED' });
  const second = await f.agents.send(f.who(f.worker), { requestId: 'second', to: f.coordinator.id, text: 'DROPPED' });
  // Persist the session before the delivery transaction, modelling the interval
  // before the hub's debounced session save. The stale copies survive restart.
  f.db.persist({ sessions: f.hub.sessions, runs: {}, alerts: [], repos: {}, digest: null, msgSeq: f.seq });
  f.db.tx(() => {
    f.db.updateDelivery(first.deliveryId, { consumedAt: Date.now() });
    f.db.updateDelivery(second.deliveryId, { droppedAt: Date.now() });
    f.db.updateTask(f.task.id, { state: 'completed' });
  });
  f.db.close();
  f.H = await startHub({ home: f.root, env: { PATH: '/usr/bin:/bin', AGENTHUB_CODEX_DISCOVER_DAYS: '0', AGENTHUB_AGENT_RECONCILE_SECONDS: '3600' } });
  f.inventory.processes.push({ pid: f.H.child.pid, kind: 'test-hub' }); f.saveInventory();
  const event = await f.H.hook('claude', 'coordinator', 'UserPromptSubmit', { prompt: 'continue', cwd: f.root });
  assert.equal(event.status, 200);
  assert.doesNotMatch(JSON.stringify(event.body), /CONSUMED|DROPPED/);
  assert.equal((await f.H.api('/api/sessions/claude:coordinator')).body.outbox.length, 0);
});

for (const transport of ['codex-queue', 'mailbox']) test(`unmuting a settled-only outbox does not push through ${transport}`, async t => {
  const f = fixture(t);
  const to = transport === 'codex-queue' ? f.worker : f.coordinator;
  const from = transport === 'codex-queue' ? f.coordinator : f.worker;
  const sent = await f.agents.send(f.who(from), { requestId: 'first', to: to.id, text: 'ALREADY_CONSUMED' });
  f.hub.sessions[to.sessionId].muted = true;
  f.db.persist({ sessions: f.hub.sessions, runs: {}, alerts: [], repos: {}, digest: null, msgSeq: f.seq });
  f.db.tx(() => { f.db.updateDelivery(sent.deliveryId, { consumedAt: Date.now() }); f.db.updateTask(f.task.id, { state: 'completed' }); });
  f.db.close();
  const bin = path.join(f.root, 'bin'), called = path.join(f.root, 'queue-called');
  fs.mkdirSync(bin); f.inventory.paths.push('bin/', 'queue-called'); f.saveInventory();
  // Only a queue submission counts: the hub also starts `codex app-server` once to name the worker's thread.
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\n[ "$1" = queue ] && printf called > '${called}'\nexit 0\n`, { mode: 0o700 });
  f.H = await startHub({ home: f.root, env: { PATH: `${bin}:/usr/bin:/bin`, AGENTHUB_CODEX_DISCOVER_DAYS: '0', AGENTHUB_AGENT_RECONCILE_SECONDS: '3600' } });
  f.inventory.processes.push({ pid: f.H.child.pid, kind: 'test-hub' }); f.saveInventory();
  let poll;
  if (transport === 'mailbox') {
    poll = f.H.api(`/mailbox/${to.sessionId}?wait=500`);
    const state = await f.H.until(s => s.hub.mailboxes.includes(to.sessionId), 2000);
    assert.equal(state.hub.mailboxes.includes(to.sessionId), true);
  }
  const unmuted = await f.H.api(`/api/sessions/${to.sessionId}/mute`, { muted: false });
  assert.equal(unmuted.status, 200);
  assert.equal(unmuted.body.flushed, null);
  assert.equal(fs.existsSync(called), false, 'nothing was submitted to the native queue');
  if (poll) assert.equal((await poll).status, 204, 'settled copies do not wake the mailbox');
  const session = (await f.H.api(`/api/sessions/${to.sessionId}`)).body;
  assert.equal(session.outbox.length, 0);
  assert.equal(session.status, 'idle');
});
