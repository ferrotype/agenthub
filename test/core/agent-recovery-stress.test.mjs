// Deterministic fault injection and seeded delivery state-machine checks. No runtimes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../server/core/db.mjs';
import { Agents, renderDelivery } from '../../server/core/delegation.mjs';
import { Identity } from '../../server/core/identity.mjs';

function fixture(t, runtime = 'claude') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-recovery-stress-'));
  const dbPath = path.join(root, 'hub/state.db');
  const ids = ['ag-coordinator', 'ag-worker'];
  const sessions = [`${runtime}:stress-coordinator`, `${runtime === 'claude' ? 'codex' : 'claude'}:stress-worker`];
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'agent-recovery-stress', root, paths: ['hub/state.db', 'inventory.json'], agents: ids, sessions, tasks: ['task-stress'], processes: [], liveHubUsed: false, cleanup: 'Close the fixture database and remove only this exact fixture root.' }, null, 2));
  const db = new Db(dbPath);
  const records = ids.map((id, i) => ({ id, runtime: sessions[i].split(':')[0], role: i ? 'worker' : 'coordinator', delegatedBy: i ? ids[0] : null, ownerId: 'owner', sessionId: sessions[i], cwd: root, model: null, label: `agenthub:${i ? 'worker' : 'coordinator'}:${id}`, state: 'registered', createdAt: 1000, attemptId: `at-${id}`, history: [] }));
  const task = { id: 'task-stress', coordinatorId: ids[0], workerId: ids[1], requestId: 'spawn-stress', prompt: 'isolated fixture', state: 'open', createdAt: 1000 };
  db.tx(() => { for (const a of records) { db.saveAgent(a); db.insertAttempt({ id: a.attemptId, agentId: a.id, kind: 'external', launchId: `launch-${a.id}`, state: 'registered', reservedAt: 1000, registeredAt: 1000 }); } db.insertTask(task); });
  let sequence = 0, failTransport = false;
  const alerts = [], released = [];
  const hub = {
    db, sessions: Object.fromEntries(records.map(a => [a.sessionId, { id: a.sessionId, sessionId: a.sessionId.split(':')[1], agent: a.runtime, agentId: a.id, cwd: root, status: 'idle', outbox: [], messages: [] }])),
    holds: new Map(), mailboxes: new Map(), alerts,
    log() {}, emit() {}, save() {}, noteMessage() {},
    releaseHold(...args) { released.push(args); },
    resolveAlerts(filter) { for (const a of alerts) if (filter(a)) a.resolved = true; },
    alert(a) { alerts.push(a); },
    async deliver(sessionId, { text, meta }) {
      if (failTransport) { failTransport = false; throw new Error('injected transport failure'); }
      const id = ++sequence;
      hub.sessions[sessionId].outbox.push({ id, text, deliveryId: meta.deliveryId });
      hub.agents.noteDeliveryMessage(meta.deliveryId, id);
      return 'outbox-next-prompt';
    },
  };
  hub.mcp = new Identity(hub, { home: root });
  // Authentication/attempt fencing has separate integration coverage; this fixture
  // exercises the real credential writes/revocations inside delivery transactions.
  hub.mcp.revalidate = who => who;
  const enrollments = records.map(a => hub.mcp.issueAgent(a, { id: a.attemptId }));
  const options = { labelThread: async () => ({ ok: true }), launch: { home: root, logDir: path.join(root, 'logs') } };
  const load = () => { hub.agents = new Agents(hub, options); };
  load();
  t.after(() => { hub.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    root, hub, ids, task, enrollments, get db() { return hub.db; }, get agents() { return hub.agents; },
    agent(i) { return hub.agents.agent(ids[i]); },
    who(i) { const a = this.agent(i); return { agent: a, agentId: a.id, sessionId: a.sessionId, attemptId: a.attemptId }; },
    restart() { hub.db.close(); hub.db = new Db(dbPath); load(); },
    failNextTransport() { failTransport = true; }, released,
  };
}

function rejectAgentSave(f, id) {
  assert.match(id, /^ag-[a-z]+$/);
  f.db.db.exec(`CREATE TRIGGER reject_agent_save BEFORE UPDATE ON agents WHEN NEW.id = '${id}' BEGIN SELECT RAISE(ABORT, 'injected agent persistence failure'); END`);
  return () => f.db.db.exec('DROP TRIGGER reject_agent_save');
}

for (const runtime of ['claude', 'codex']) {
  test(`${runtime}: owner-stop persistence failure is retryable without a false ended cache`, async t => {
    const f = fixture(t, runtime);
    const sent = await f.agents.send(f.who(1), { to: f.ids[0], requestId: 'pending', text: 'must remain pending until stop commits' });
    const before = structuredClone(f.agent(0));
    const restore = rejectAgentSave(f, f.ids[0]);
    await assert.rejects(f.agents.stop(f.ids[0]), /injected agent persistence failure/);
    restore();
    assert.deepEqual(f.agent(0), before, 'failed stop must not end the in-memory agent');
    assert.equal(f.db.agent(f.ids[0]).state, 'registered');
    assert.equal(f.db.task(f.task.id).state, 'open');
    assert.equal(f.db.delivery(sent.deliveryId).droppedAt, null);
    assert.equal(f.db.enrollment(f.enrollments[0].id).revokedAt, null);
    assert.equal(f.released.length, 0);
    const stopped = await f.agents.stop(f.ids[0]);
    assert.equal(stopped.already, false);
    assert.equal(f.db.delivery(sent.deliveryId).consumedAt, null);
    assert.ok(f.db.delivery(sent.deliveryId).droppedAt);
    assert.equal(f.agent(1).state, 'ended', 'successful retry also stops the open-task worker');
    assert.ok(f.db.enrollment(f.enrollments[0].id).revokedAt);
  });

  test(`${runtime}: acknowledgement persistence failure leaves no phantom history`, async t => {
    const f = fixture(t, runtime);
    const sent = await f.agents.send(f.who(1), { to: f.ids[0], requestId: 'pending', text: 'ACK only after commit' });
    const d = f.db.delivery(sent.deliveryId), before = structuredClone(f.agent(0));
    const restore = rejectAgentSave(f, f.ids[0]);
    assert.throws(() => f.agents.acknowledge(f.who(0), d.id, { text: renderDelivery(d) }), /injected agent persistence failure/);
    restore();
    assert.deepEqual(f.agent(0), before);
    assert.equal(f.db.delivery(d.id).consumedAt, null);
    assert.equal(f.hub.sessions[f.agent(0).sessionId].outbox.length, 1);
    f.agents.acknowledge(f.who(0), d.id, { text: renderDelivery(d) });
    assert.equal(f.agent(0).history.filter(h => h.event === 'acknowledged').length, 1);
  });

  test(`${runtime}: failed resume reservation preserves the current attempt and retry budget`, async t => {
    const f = fixture(t, runtime);
    f.agent(0).spec = { agent: runtime, permissionMode: 'dontAsk', cwd: f.root };
    f.db.tx(() => f.db.saveAgent(f.agent(0)));
    await f.agents.send(f.who(1), { to: f.ids[0], requestId: 'pending', text: 'resume after durable reservation' });
    f.agent(0).recovery = { attempts: 1, pending: ['old-pending'], nested: { marker: 'unchanged' } };
    f.db.tx(() => f.db.saveAgent(f.agent(0)));
    const before = structuredClone(f.agent(0));
    const restore = rejectAgentSave(f, f.ids[0]);
    await assert.rejects(f.agents.resume(f.agent(0), f.db.pendingDeliveries(f.ids[0])), /injected agent persistence failure/);
    restore();
    assert.deepEqual(f.agent(0), before, 'uncommitted attempts must not replace the current cached identity');
    assert.equal(f.db.attemptsOf(f.ids[0]).length, 1);
    assert.equal(f.db.enrollment(f.enrollments[0].id).revokedAt, null);
    assert.equal(f.db.db.prepare('SELECT count(*) AS count FROM enrollments').get().count, 2, 'the new enrollment rolled back too');
    assert.equal(f.hub.sessions[f.agent(0).sessionId].outbox.length, 1);
    assert.equal(f.db.pendingDeliveries(f.ids[0]).length, 1);
    let launched = 0;
    f.agents.launchAttempt = async () => { launched++; return null; };
    await f.agents.resume(f.agent(0), f.db.pendingDeliveries(f.ids[0]));
    assert.equal(launched, 1, 'retry launches only after the new reservation commits');
    assert.equal(f.db.attemptsOf(f.ids[0]).length, 2);
    assert.equal(f.agent(0).recovery.attempts, 2, 'the failed reservation did not spend a retry');
    assert.ok(f.db.enrollment(f.enrollments[0].id).revokedAt);
  });

  test(`${runtime}: failed agent-failure transaction preserves worker/task/credential state`, async t => {
    const f = fixture(t, runtime), before = structuredClone(f.agent(1));
    const restore = rejectAgentSave(f, f.ids[1]);
    assert.throws(() => f.agents.failAgent(f.agent(1), 'fixture launch failure'), /injected agent persistence failure/);
    restore();
    assert.deepEqual(f.agent(1), before);
    assert.equal(f.db.task(f.task.id).state, 'open');
    assert.equal(f.db.enrollment(f.enrollments[1].id).revokedAt, null);
    assert.equal(f.hub.alerts.length, 0);
    assert.equal(f.db.pendingDeliveries(f.ids[0]).length, 0);
    f.agents.failAgent(f.agent(1), 'fixture launch failure');
    await Promise.resolve();
    assert.equal(f.agent(1).state, 'failed');
    assert.equal(f.db.task(f.task.id).state, 'cancelled');
    assert.ok(f.db.enrollment(f.enrollments[1].id).revokedAt);
    assert.equal(f.db.pendingDeliveries(f.ids[0]).length, 1);
  });

  test(`${runtime}: overlapping completion retries return one durable result while transport is pending`, async t => {
    const f = fixture(t, runtime);
    let finish, calls = 0;
    f.hub.deliver = () => { calls++; return new Promise(resolve => { finish = resolve; }); };
    const body = { requestId: 'complete-once', result: 'exactly one durable result' };
    const first = f.agents.complete(f.who(1), f.task.id, body);
    const retries = await Promise.all(Array.from({ length: 12 }, () => f.agents.complete(f.who(1), f.task.id, body)));
    assert.equal(calls, 1);
    assert.equal(new Set(retries.map(r => r.receipt.deliveryId)).size, 1);
    assert.equal(f.db.deliveriesOf(f.ids[0]).length, 1);
    const delivery = f.db.pendingDeliveries(f.ids[0])[0];
    f.agents.acknowledge(f.who(0), delivery.id, { text: renderDelivery(delivery) });
    finish('fixture-transport');
    const result = await first;
    assert.deepEqual(result.receipt, retries[0].receipt);
    f.restart();
    assert.equal(f.db.pendingDeliveries(f.ids[0]).length, 0);
    assert.equal(f.db.deliveriesOf(f.ids[0]).length, 1);
  });
}

function random(seed) { let state = seed >>> 0; return n => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) % n; }; }

for (const runtime of ['claude', 'codex']) {
  test(`${runtime}: seeded delivery traces preserve exactly-once acceptance and ACK-only consumption across restart`, async t => {
    for (let seed = 1; seed <= 16; seed++) await t.test(`seed ${seed}`, async t => {
      const f = fixture(t, runtime), pick = random(seed), ledger = new Map(), requests = new Map();
      let requestNumber = 0;
      const assertState = () => {
        const rows = f.db.deliveriesOf(f.ids[0]);
        assert.equal(rows.length, ledger.size);
        for (const d of rows) {
          const expected = ledger.get(d.id);
          assert.ok(expected, 'no unaccounted-for message');
          assert.equal(d.text, expected.text);
          assert.equal(Boolean(d.consumedAt), expected.consumed);
          assert.equal(d.droppedAt, null);
          assert.equal(d.attempts.filter(a => a.transport === 'acknowledged').length, expected.consumed ? 1 : 0);
        }
        for (let i = 0; i < 2; i++) {
          const expected = [...ledger].filter(([, d]) => d.to === i && !d.consumed).map(([id]) => id).sort();
          assert.deepEqual(f.db.pendingDeliveries(f.ids[i]).map(d => d.id).sort(), expected);
        }
      };
      for (let step = 0; step < 80; step++) {
        const operation = pick(7);
        if (operation === 0 || !ledger.size) {
          const from = pick(2), to = 1 - from, requestId = `seed-${seed}-message-${requestNumber++}`;
          const text = `seed ${seed}, step ${step}\nsecond line with trailing spaces  \nUnicode: α🙂\t`;
          const failing = pick(3) === 0;
          if (failing) f.failNextTransport();
          let receipt;
          try { receipt = await f.agents.send(f.who(from), { to: f.ids[to], requestId, text }); assert.equal(failing, false); }
          catch (error) { assert.equal(failing, true); assert.match(error.message, /injected transport failure/); }
          const d = f.db.deliveryBySend(f.ids[from], requestId);
          assert.ok(d, 'transport failure cannot lose accepted data');
          if (receipt) assert.equal(receipt.deliveryId, d.id);
          ledger.set(d.id, { text, to, from, consumed: false }); requests.set(d.id, requestId);
        } else if (operation === 1) {
          const [id, d] = [...ledger][pick(ledger.size)];
          const result = await f.agents.send(f.who(d.from), { to: f.ids[d.to], requestId: requests.get(id), text: d.text });
          assert.equal(result.replayed, true); assert.equal(result.deliveryId, id);
        } else if (operation === 2) {
          const to = pick(2), result = f.agents.receive(f.who(to));
          assert.deepEqual(result.items.map(d => d.id).sort(), [...ledger].filter(([, d]) => d.to === to && !d.consumed).map(([id]) => id).sort());
        } else if (operation === 3) {
          const [id, d] = [...ledger][pick(ledger.size)], row = f.db.delivery(id);
          const text = renderDelivery(row).replaceAll('\n', ' \t\r\n') + ' \t';
          const result = f.agents.acknowledge(f.who(d.to), id, { text });
          assert.equal(result.replayed, d.consumed); d.consumed = true;
        } else if (operation === 4) {
          const [id, d] = [...ledger][pick(ledger.size)], before = f.db.delivery(id);
          assert.throws(() => f.agents.acknowledge(f.who(d.to), id, { text: renderDelivery(before) + ' changed' }), { code: 'delivery_mismatch' });
          assert.deepEqual(f.db.delivery(id), before);
        } else if (operation === 5) f.restart();
        else {
          const [id, expected] = [...ledger][pick(ledger.size)], d = f.db.delivery(id);
          await Promise.all(Array.from({ length: 5 }, () => f.agents.dispatch(d)));
          f.agents.injected(id, 'fixture-transport');
          if (expected.consumed) assert.deepEqual(f.db.delivery(id), d, 'late transport accounting cannot alter a settled receipt');
        }
        assertState();
      }
      for (const [id, d] of ledger) if (!d.consumed) { f.agents.acknowledge(f.who(d.to), id, { text: renderDelivery(f.db.delivery(id)) }); d.consumed = true; }
      f.restart(); assertState();
      const completed = await f.agents.complete(f.who(1), f.task.id, { requestId: 'complete-stress', result: `done seed ${seed}` });
      f.restart();
      const replay = await f.agents.complete(f.who(1), f.task.id, { requestId: 'complete-stress', result: `done seed ${seed}` });
      assert.equal(replay.repeated, true); assert.deepEqual(replay.receipt, completed.receipt);
      assert.equal(f.db.deliveriesOf(f.ids[0]).filter(d => d.kind === 'result').length, 1);
    });
  });
}
