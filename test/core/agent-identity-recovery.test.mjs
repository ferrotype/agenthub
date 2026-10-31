// Credential fencing across recovery and delayed request bodies, without model or live-hub access.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Db, MIGRATION_SQL, SCHEMA_VERSION } from '../../server/core/db.mjs';
import { Agents, renderDelivery } from '../../server/core/delegation.mjs';
import { Identity } from '../../server/core/identity.mjs';

function fixture(t, coordinatorKind = 'launch') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-identity-recovery-'));
  const home = path.join(root, 'hub');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'agent-identity-recovery', root, agenthubHome: home, paths: ['hub/state.db', 'hub/state.db-wal', 'hub/state.db-shm'], processes: [], sessions: ['claude:fixture-coordinator', 'codex:fixture-worker'], cleanup: 'Close the fixture database and remove this exact root.', liveHubUsed: false }));
  const db = new Db(path.join(home, 'state.db'));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const hub = { db, sessions: {}, holds: new Map(), log() {}, emit() {}, save() {}, resolveAlerts() {}, noteMessage() {}, deliver: async () => 'outbox-next-prompt' };
  const agents = hub.agents = new Agents(hub, { labelThread: async () => ({ ok: true }), launch: { home: root } });
  const identity = hub.mcp = new Identity(hub, { home });
  const coordinator = { id: 'ag-coordinator', role: 'coordinator', runtime: 'claude', ownerId: 'owner', delegatedBy: null, sessionId: 'claude:fixture-coordinator', cwd: root, label: 'agenthub:coordinator:fixture', state: 'registered', createdAt: 1, attemptId: 'at-coordinator', history: [], spec: { agent: 'claude', cwd: root, permissionMode: 'dontAsk' } };
  const worker = { id: 'ag-worker', role: 'worker', runtime: 'codex', ownerId: 'owner', delegatedBy: coordinator.id, sessionId: 'codex:fixture-worker', cwd: root, label: 'agenthub:worker:fixture', state: 'registered', createdAt: 2, attemptId: 'at-worker', history: [] };
  db.tx(() => {
    for (const a of [coordinator, worker]) {
      db.saveAgent(a);
      db.insertAttempt({ id: a.attemptId, agentId: a.id, kind: a === coordinator ? coordinatorKind : 'launch', launchId: `launch-${a.id}`, state: 'registered', registeredAt: 3, reservedAt: 2 });
      agents.agents.set(a.id, a);
      hub.sessions[a.sessionId] = { id: a.sessionId, agent: a.runtime, sessionId: a.sessionId.split(':')[1], cwd: root, outbox: [] };
    }
    db.insertTask({ id: 'task-fixture', workerId: worker.id, coordinatorId: coordinator.id, requestId: 'spawn-fixture', prompt: 'Fixture task', state: 'open', createdAt: 3 });
  });
  const enrollment = identity.issueAgent(coordinator, agents.current(coordinator));
  const connected = identity.connect({ token: enrollment.token, requestId: 'connect-first' }).receipt;
  return { root, home, db, hub, agents, identity, coordinator, worker, enrollment, connected };
}

test('resume keeps the runtime session but rotates credentials and fences the prior attempt', async t => {
  const f = fixture(t);
  const { db, agents, identity, coordinator, worker, enrollment, connected } = f;
  const firstAttempt = coordinator.attemptId;
  const oldPrincipal = identity.resolve(connected.handle);
  const delivery = await agents.enqueue({ from: worker, to: coordinator, task: db.task('task-fixture'), kind: 'result', text: 'Original result with a fresh proof' });
  let launched;
  agents.launchAttempt = async (agent, attempt, options) => {
    launched = options;
    db.updateAttempt(attempt.id, { state: 'registered', registeredAt: Date.now() });
    agent.state = 'registered'; db.saveAgent(agent);
  };
  await agents.resume(coordinator, [delivery]);
  assert.notEqual(coordinator.attemptId, firstAttempt);
  assert.deepEqual(launched.resume, { sessionId: 'fixture-coordinator' });
  assert.equal(coordinator.sessionId, 'claude:fixture-coordinator');
  assert.equal(db.handle(connected.handleId).attemptId, firstAttempt, 'old handles are never promoted to a new attempt');
  assert.throws(() => identity.resolve(connected.handle), { code: 'attempt_superseded' });
  assert.throws(() => identity.connect({ token: enrollment.token, requestId: 'connect-first' }), { code: 'attempt_superseded' }, 'used enrollment replay cannot resurrect the old attempt');
  assert.throws(() => agents.acknowledge(oldPrincipal, delivery.id, { text: renderDelivery(delivery) }), { code: 'attempt_superseded' });
  assert.equal(db.delivery(delivery.id).consumedAt, null);

  const token = launched.prompt.match(/agenthub-enroll:[A-Za-z0-9_.-]+/)[0];
  assert.notEqual(token, enrollment.token);
  const current = identity.connect({ token, requestId: 'connect-resumed' }).receipt;
  assert.notEqual(current.handle, connected.handle);
  assert.equal(current.sessionId, connected.sessionId);
  assert.equal(identity.connect({ token, requestId: 'connect-resumed' }).receipt.handle, current.handle, 'connect retry still recovers a valid current receipt');
  const receipt = agents.acknowledge(identity.resolve(current.handle), delivery.id, { text: renderDelivery(delivery) });
  assert.equal(receipt.state, 'consumed');
  assert.equal(receipt.replayed, false);
  assert.equal(db.delivery(delivery.id).attempts.at(-1).attemptId, coordinator.attemptId);
});

test('resume closes each replaced external attempt without rewriting terminal attempt history', async t => {
  const { db, agents, coordinator } = fixture(t, 'external');
  agents.launchAttempt = async () => undefined;
  const first = coordinator.attemptId;
  await agents.resume(coordinator, []);
  const closed = db.attempt(first);
  assert.equal(closed.state, 'superseded');
  assert.ok(closed.exitedAt >= closed.registeredAt);
  assert.deepEqual(closed.exit, { reason: 'replaced by hub resume', replacementAttemptId: coordinator.attemptId });
  const managed = coordinator.attemptId;
  db.updateAttempt(managed, { state: 'exited', exitedAt: 123, exit: { code: 0 } });
  const managedExit = db.attempt(managed);
  // A subsequent hand continuation followed by another unattended recovery.
  db.insertAttempt({ id: 'at-manual', agentId: coordinator.id, kind: 'external', launchId: 'manual-launch', state: 'registered', reservedAt: 124, registeredAt: 125 });
  coordinator.attemptId = 'at-manual';
  db.saveAgent(coordinator);
  await agents.resume(coordinator, []);
  assert.equal(db.attempt('at-manual').state, 'superseded');
  assert.equal(db.attempt('at-manual').exit.replacementAttemptId, coordinator.attemptId);
  assert.deepEqual(db.attempt(first), closed);
  assert.deepEqual(db.attempt(managed), managedExit);
  // An external attempt already closed by another path retains its exit evidence.
  db.updateAttempt('at-manual', { state: 'exited', exitedAt: 456, exit: { reason: 'observed SessionEnd' } });
  const externalExit = db.attempt('at-manual');
  coordinator.attemptId = 'at-manual';
  await agents.resume(coordinator, []);
  assert.deepEqual(db.attempt('at-manual'), externalExit);
});

test('failed resume reservation rolls back closing the external attempt and credential revocation', async t => {
  const { db, agents, identity, coordinator, connected } = fixture(t, 'external');
  const original = db.attempt(coordinator.attemptId);
  const originalAgent = structuredClone(coordinator);
  agents.launchAttempt = async () => assert.fail('an uncommitted reservation must not launch');
  identity.issueAgent = () => { throw new Error('fixture enrollment persistence failure'); };
  await assert.rejects(agents.resume(coordinator, []), /fixture enrollment persistence failure/);
  assert.deepEqual(db.attempt(original.id), original);
  assert.deepEqual(coordinator, originalAgent);
  assert.deepEqual(db.attemptsOf(coordinator.id), [original]);
  assert.equal(identity.resolve(connected.handle).attemptId, original.id);
});

test('agent operations revalidate a principal captured before the owner revoked its handle', async t => {
  const { db, agents, identity, coordinator, worker, connected, enrollment } = fixture(t);
  const principal = identity.resolve(connected.handle); // HTTP header checked before the request body arrives.
  const delivery = await agents.enqueue({ from: worker, to: coordinator, task: db.task('task-fixture'), kind: 'message', text: 'Pending message' });
  identity.revokeAgent(coordinator, 'owner reissued while body was arriving');
  assert.throws(() => identity.connect({ token: enrollment.token, requestId: 'connect-first' }), { code: 'token_revoked' });
  const operations = [
    () => agents.spawn(principal, { requestId: 'stale-spawn', runtime: 'claude', prompt: 'Must not launch' }),
    () => agents.send(principal, { requestId: 'stale-send', to: worker.id, text: 'Must not enqueue' }),
    () => agents.receive(principal),
    () => agents.complete(principal, 'task-fixture', { requestId: 'stale-complete', result: 'Must not complete' }),
    () => agents.acknowledge(principal, delivery.id, { text: renderDelivery(delivery) }),
    () => agents.status(principal, coordinator.id),
  ];
  for (const operation of operations) await assert.rejects(Promise.resolve().then(operation), { code: 'handle_revoked' });
  assert.equal(db.pendingDeliveries(coordinator.id).length, 1);
  assert.equal(db.pendingDeliveries(worker.id).length, 0);
  assert.equal(db.task('task-fixture').state, 'open');
});

test('migration 11 preserves version-10 delivery data and separates owner drops from consumption', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-identity-upgrade-'));
  const file = path.join(root, 'state.db');
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'agent-identity-upgrade', root, paths: ['state.db', 'state.db-wal', 'state.db-shm'], processes: [], cleanup: 'Close this fixture database and remove this exact root.', liveHubUsed: false }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = new DatabaseSync(file);
  const text = 'A persisted version-10 result';
  try {
    old.exec('PRAGMA foreign_keys = OFF; BEGIN');
    for (let i = 0; i < 10; i++) old.exec(MIGRATION_SQL[i]);
    old.exec('PRAGMA user_version = 10; COMMIT; PRAGMA foreign_keys = ON');
    old.exec('BEGIN');
    for (const id of ['a', 'b']) old.prepare('INSERT INTO agents (id,runtime,role,owner_id,cwd,label,state,created_at,data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, 'claude', 'coordinator', 'owner', root, id, 'registered', 1, '{}');
    old.prepare('INSERT INTO agent_deliveries (id,to_agent_id,from_agent_id,kind,text,text_hash,accepted_at,attempts) VALUES (?,?,?,?,?,?,?,?)').run('d-old', 'a', 'b', 'message', text, crypto.createHash('sha256').update(text).digest('hex'), 5, '[]');
    const settled = old.prepare('INSERT INTO agent_deliveries (id,to_agent_id,from_agent_id,kind,text,text_hash,accepted_at,consumed_at,attempts) VALUES (?,?,?,?,?,?,?,?,?)');
    settled.run('d-acked', 'a', 'b', 'message', 'Acknowledged before upgrade', 'acked-hash', 5, 10, JSON.stringify([{ transport: 'acknowledged', at: 10 }]));
    settled.run('d-dropped', 'a', 'b', 'message', 'Dropped before upgrade', 'dropped-hash', 5, 12, JSON.stringify([{ transport: 'dropped', at: 12, reason: 'owner stopped' }]));
    old.exec('COMMIT');
  } finally { old.close(); }
  const db = new Db(file);
  try {
    assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.ok(SCHEMA_VERSION >= 11);
    assert.equal(db.delivery('d-old').text, text);
    assert.equal(db.delivery('d-old').acceptedAt, 5);
    assert.equal(db.delivery('d-old').droppedAt, null);
    assert.equal(db.delivery('d-acked').consumedAt, 10, 'real acknowledgement remains consumption');
    assert.equal(db.delivery('d-acked').droppedAt, null);
    assert.equal(db.delivery('d-dropped').consumedAt, null, 'legacy owner stop is no longer represented as acknowledgement');
    assert.equal(db.delivery('d-dropped').droppedAt, 12);
    assert.equal(db.delivery('d-dropped').attempts[0].reason, 'owner stopped');
    assert.equal(db.pendingDeliveries('a').length, 1);
    db.tx(() => db.updateDelivery('d-old', { droppedAt: 20 }));
    assert.equal(db.delivery('d-old').droppedAt, 20);
    assert.equal(db.delivery('d-old').consumedAt, null);
    assert.deepEqual(db.pendingDeliveries('a'), []);
    assert.deepEqual(db.agentsWithPendingDeliveries(), []);
    assert.deepEqual(db.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});
