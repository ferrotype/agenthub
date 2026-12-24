import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Db } from '../../server/core/db.mjs';
import { Agents, canonical, renderDelivery } from '../../server/core/delegation.mjs';
import { startHub } from '../helpers.mjs';

function fixture(t, { runtime = 'codex', role = 'coordinator', pid = null, pending = true, ended = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-next-recovery-'));
  const inventory = { task: 'agenthub-next-recovery', root, paths: ['hub/state.db'], processes: [], sessions: [`${runtime}:next-recovery`], agents: ['ag_next', 'ag_peer'], liveHubUsed: false, cleanup: 'Close the fixture database, stop only recorded test hubs, then remove this exact root.' };
  const record = () => fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify(inventory, null, 2)); record();
  const db = new Db(path.join(root, 'hub/state.db'));
  let closed = false;
  const close = () => { if (!closed) { db.close(); closed = true; } };
  const cleanups = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); close(); fs.rmSync(root, { recursive: true, force: true }); });
  const a = { id: 'ag_next', runtime, role, ownerId: 'owner', delegatedBy: role === 'worker' ? 'ag_peer' : null, sessionId: `${runtime}:next-recovery`, cwd: root, model: null, label: `agenthub:${role}:ag_next`, state: ended ? 'ended' : 'working', createdAt: 1000, attemptId: 'at_next', history: [] };
  const peer = { ...a, id: 'ag_peer', role: role === 'worker' ? 'coordinator' : 'worker', delegatedBy: role === 'worker' ? null : a.id, sessionId: null, attemptId: null, state: 'ended' };
  const attempt = { id: a.attemptId, agentId: a.id, kind: role === 'worker' ? 'launch' : 'external', launchId: 'launch-next', pid, state: ended ? 'exited' : 'registered', reservedAt: 1000, startedAt: 1000, registeredAt: 1000 };
  const s = { id: a.sessionId, agent: runtime, agentId: a.id, sessionId: 'next-recovery', cwd: root, status: 'working', pid, statusSource: 'hook', lastEvent: 'Stop', lastEventAt: 1001, hookSeen: true, messages: [], outbox: [], turns: 0, toolCalls: 0 };
  const d = { id: 'd_next', toAgentId: a.id, fromAgentId: peer.id, kind: 'message', text: 'Pending fixture message', acceptedAt: 1002, attempts: [] };
  d.textHash = crypto.createHash('sha256').update(canonical(renderDelivery(d))).digest('hex');
  db.tx(() => { for (const agent of role === 'worker' ? [peer, a] : [a, peer]) db.saveAgent(agent); db.insertAttempt(attempt); if (pending) db.insertDelivery(d); });
  const alerts = [], deliveries = [], releases = [];
  const hub = { db, sessions: { [s.id]: s }, holds: new Map(), mailboxes: new Map(), alerts, log() {}, emit() {}, save() {},
    alert(value) { if (!alerts.some(x => x.key === value.key)) alerts.push(value); },
    resolveAlerts(filter) { for (const alert of alerts) if (filter(alert)) alert.resolved = true; },
    releaseHold(...args) { releases.push(args); }, deliver: async (...args) => { deliveries.push(args); return 'queued'; },
    mcp: { revokeAgent() {} } };
  let clock = 2000;
  const alive = new Set(), commands = new Map();
  const options = { launch: { home: root }, clock: () => clock, processAlive: id => alive.has(id), processCommand: id => commands.get(id) || '', labelThread: async () => ({ ok: true }), labelBackoffMs: 10, labelPendingMs: 20 };
  const agents = hub.agents = new Agents(hub, options);
  const agent = agents.agent(a.id);
  let resumes = 0;
  agents.resume = async () => { resumes++; };
  const hook = (event, pid = null) => ({ session_id: s.sessionId, hook_event_name: event, hub_env: pid == null ? {} : runtime === 'claude' ? { CLAUDE_PID: String(pid) } : { PPID: String(pid) } });
  return { root, inventory, record, db, close, cleanups, hub, agents, agent, s, d, attempt, alerts, deliveries, releases, options, alive, commands, hook, time(value) { clock = value; }, resumes: () => resumes };
}

for (const runtime of ['claude', 'codex']) {
  test(`${runtime}: inactivity without a PID stays unknown; explicit current end permits recovery`, async t => {
    const f = fixture(t, { runtime });
    f.s.status = 'ended'; f.s.endReason = 'stale (no events for a long time)';
    await f.agents.reconcile(); await f.agents.reconcile();
    assert.equal(f.resumes(), 0); assert.equal(f.agent.liveness.state, 'unknown');
    assert.equal(f.alerts.filter(a => !a.resolved).length, 1);
    assert.equal(f.db.pendingDeliveries(f.agent.id).length, 1);
    f.agents.onHook(f.s, f.hook('SessionEnd'));
    await f.agents.reconcile();
    assert.equal(f.resumes(), 1); assert.equal(f.agent.liveness.state, 'dead');
    assert.equal(f.alerts.filter(a => !a.resolved).length, 0);
  });

  test(`${runtime}: current PID refresh fences late starts/ends and retains conflicting processes`, async t => {
    const f = fixture(t, { runtime, pid: 101 });
    f.alive.add(101); f.alive.add(202); f.commands.set(101, runtime); f.commands.set(202, runtime);
    const start = f.hook('SessionStart', 202);
    assert.equal(f.agents.checkHook(runtime, start), null); f.agents.onHook(f.s, start);
    assert.equal(f.agents.current(f.agent).pid, 202);
    for (const event of ['SessionStart', 'SessionEnd']) assert.equal(f.agents.checkHook(runtime, f.hook(event, 101)).code, 'external_process_mismatch');
    f.alive.delete(202); // The newer process died, but the retired process has not.
    await f.agents.reconcile(); assert.equal(f.resumes(), 0); assert.equal(f.agent.liveness.state, 'unknown');
    f.alive.delete(101);
    await f.agents.reconcile(); assert.equal(f.resumes(), 1); assert.equal(f.agent.liveness.state, 'dead');
  });

  test(`${runtime}: a PID-less restart cannot erase former-process evidence or accept its delayed end`, async t => {
    const f = fixture(t, { runtime, pid: 101 });
    f.agents.onHook(f.s, f.hook('SessionStart'));
    assert.equal(f.agent.externalObservation.pid, 101); assert.equal(f.agent.externalObservation.ambiguous, true);
    for (const event of ['SessionStart', 'SessionEnd']) assert.equal(f.agents.checkHook(runtime, f.hook(event, 101)).code, 'external_process_mismatch');
    await f.agents.reconcile(); assert.equal(f.resumes(), 0); assert.equal(f.agent.liveness.state, 'unknown');
    f.alive.add(202); f.commands.set(202, runtime);
    f.agents.onHook(f.s, f.hook('SessionStart', 202));
    await f.agents.reconcile(); assert.equal(f.resumes(), 0); assert.equal(f.agent.liveness.state, 'unknown');
    f.alive.delete(202);
    await f.agents.reconcile(); assert.equal(f.resumes(), 0, 'a later known process cannot prove the unidentified process exited');
    assert.equal(f.alerts.filter(a => !a.resolved).length, 1);
  });

  test(`${runtime}: a lost SessionStart cannot hide a new process behind a rejected later hook`, async t => {
    const f = fixture(t, { runtime, pid: 101 });
    f.alive.add(202); f.commands.set(202, runtime);
    for (const event of ['PostToolUse', 'Stop']) assert.equal(f.agents.checkHook(runtime, f.hook(event, 202)).code, 'external_process_mismatch', event);
    assert.deepEqual(f.agent.externalObservation.conflictingPids, [202]);
    await f.agents.reconcile(); assert.equal(f.resumes(), 0); assert.equal(f.agent.liveness.state, 'unknown');
    f.agents.onHook(f.s, f.hook('SessionStart', 202));
    await f.agents.reconcile(); assert.equal(f.resumes(), 0); assert.equal(f.agent.liveness.state, 'live');
    assert.equal(f.alerts.filter(a => !a.resolved).length, 0);
  });

  test(`${runtime}: after a lost SessionStart the new process's prompt opens it, once the old process is gone`, async t => {
    const f = fixture(t, { runtime, pid: 101 });
    f.alive.add(101); f.alive.add(202); f.commands.set(101, runtime); f.commands.set(202, runtime);
    const prompt = f.hook('UserPromptSubmit', 202);
    assert.equal(f.agents.checkHook(runtime, prompt).code, 'external_process_mismatch', 'two processes at once: nobody takes over');
    assert.equal(f.agent.externalObservation.pid, 101);
    f.alive.delete(101);
    assert.equal(f.agents.checkHook(runtime, prompt), null); f.agents.onHook(f.s, prompt);
    assert.deepEqual([f.agent.externalObservation.pid, f.agent.externalObservation.retiredPids, f.agent.externalObservation.conflictingPids], [202, [101], []]);
    assert.equal(f.agents.current(f.agent).pid, 202);
    await f.agents.reconcile(); assert.equal(f.resumes(), 0); assert.equal(f.agent.liveness.state, 'live');
    for (const event of ['UserPromptSubmit', 'Stop', 'SessionEnd']) assert.equal(f.agents.checkHook(runtime, f.hook(event, 101)).code, 'external_process_mismatch', `a late ${event} of the old process`);
    assert.equal(f.agents.checkHook(runtime, f.hook('Stop', 202)), null);
  });

  test(`${runtime}: a prompt does not settle which process an unidentified restart left behind`, t => {
    const f = fixture(t, { runtime, pid: 101 });
    f.agents.onHook(f.s, f.hook('SessionStart')); // from a process that named no pid
    f.alive.add(202); f.commands.set(202, runtime);
    assert.equal(f.agents.checkHook(runtime, f.hook('UserPromptSubmit', 202)).code, 'external_process_mismatch');
    assert.equal(f.agent.externalObservation.ambiguous, true);
  });

  test(`${runtime}: repeated unidentified starts cannot turn one SessionEnd into proof every process exited`, async t => {
    const f = fixture(t, { runtime });
    f.agents.onHook(f.s, f.hook('SessionStart'));
    f.agents.onHook(f.s, f.hook('SessionStart'));
    assert.equal(f.agents.checkHook(runtime, f.hook('SessionEnd')).code, 'external_process_mismatch');
    f.agents.onHook(f.s, f.hook('SessionEnd'));
    await f.agents.reconcile(); assert.equal(f.resumes(), 0); assert.equal(f.agent.liveness.state, 'unknown');
  });

  test(`${runtime}: PID-less activity preserves lost-start ambiguity after the known process exits`, async t => {
    const f = fixture(t, { runtime, pid: 101 });
    f.alive.add(101); f.commands.set(101, runtime);
    f.agents.onHook(f.s, f.hook('UserPromptSubmit'));
    assert.equal(f.agent.externalObservation.ambiguous, true);
    await f.agents.reconcile(); assert.equal(f.resumes(), 0); assert.equal(f.agent.liveness.state, 'unknown');
    f.alive.delete(101);
    await f.agents.reconcile(); assert.equal(f.resumes(), 0); assert.equal(f.agent.liveness.state, 'unknown');
    f.agents.onHook(f.s, f.hook('PreToolUse'));
    f.agents.onHook(f.s, f.hook('SessionEnd', 101));
    await f.agents.reconcile(); assert.equal(f.resumes(), 0);
  });

  test(`${runtime}: a held connection or verified PID proves live, while unreadable identity remains unknown`, async t => {
    const f = fixture(t, { runtime, pid: 101 });
    f.alive.add(101); f.commands.set(101, runtime);
    f.agents.onHook(f.s, f.hook('SessionEnd', 101));
    await f.agents.reconcile(); assert.equal(f.resumes(), 0); assert.equal(f.agent.liveness.state, 'live', 'SessionEnd cannot overlap a still-live recorded process');
    f.commands.delete(101);
    await f.agents.reconcile(); assert.equal(f.agent.liveness.state, 'unknown');
    f.hub.holds.set(f.s.id, {});
    await f.agents.reconcile(); assert.equal(f.agent.liveness.state, 'live'); assert.equal(f.resumes(), 0);
    assert.equal(f.alerts.filter(a => !a.resolved).length, 0);
    f.hub.holds.clear();
    await f.agents.reconcile(); assert.equal(f.agent.liveness.state, 'unknown');
    assert.equal(f.alerts.filter(a => !a.resolved).length, 1, 'a later uncertainty episode gets one visible alert');
  });
}

test('external observations survive restart; owner stop never signals the external process', async t => {
  const f = fixture(t, { runtime: 'claude', pid: 101 });
  f.agents.onHook(f.s, f.hook('SessionStart', 202));
  const restored = new Agents(f.hub, f.options), a = restored.agent(f.agent.id);
  assert.deepEqual(a.externalObservation.retiredPids, [101]);
  assert.equal(restored.checkHook('claude', f.hook('SessionEnd', 101)).code, 'external_process_mismatch');
  delete f.s.agentId;
  restored.onHook(f.s, f.hook('SessionStart', 202));
  assert.equal(f.s.agentId, a.id, 'a hook restores the session backlink after a lost session save');
  restored.terminateAttempt = async () => { throw new Error('external process must not be signalled'); };
  await restored.stop(a.id);
  assert.equal(a.state, 'ended'); assert.equal(f.db.delivery(f.d.id).consumedAt, null); assert.ok(f.db.delivery(f.d.id).droppedAt);
});

test('Codex label failures retry with persisted backoff, including ended workers, then stop at the bound', async t => {
  const f = fixture(t, { role: 'worker', ended: true, pending: false }); let calls = 0;
  f.agents.labelThread = async () => { calls++; return { ok: false, error: 'fixture transient failure' }; };
  await f.agents.labelCodexThread(f.agent); assert.equal(calls, 1);
  assert.equal(f.db.agents().find(a => a.id === f.agent.id).codexLabel.nextAt, 2010);
  await f.agents.labelCodexThread(f.agent); assert.equal(calls, 1);
  f.time(2010); await f.agents.labelCodexThread(f.agent); assert.equal(calls, 2); assert.equal(f.agent.codexLabel.nextAt, 2030);
  f.time(2030); await f.agents.labelCodexThread(f.agent); assert.equal(calls, 3); assert.equal(f.agent.codexLabel.exhausted, true);
  f.time(9000); await f.agents.labelCodexThread(f.agent); assert.equal(calls, 3);
});

test('a transient label failure succeeds on retry and survives reload without another RPC', async t => {
  const f = fixture(t, { role: 'worker', ended: true, pending: false }); let calls = 0;
  const labelThread = async () => ({ ok: ++calls > 1, error: 'first call failed' });
  f.agents.labelThread = labelThread;
  await f.agents.labelCodexThread(f.agent); f.time(2010); await f.agents.labelCodexThread(f.agent);
  assert.equal(f.agent.codexLabel.state, 'set');
  const restored = new Agents(f.hub, { ...f.options, labelThread });
  await restored.labelCodexThread(restored.agent(f.agent.id)); assert.equal(calls, 2);
});

test('a label left pending by a hub restart retries after its persisted deadline', async t => {
  const f = fixture(t, { role: 'worker', ended: true, pending: false });
  f.agents.labelThread = () => new Promise(() => {});
  f.agents.labelCodexThread(f.agent); // simulates the vanished hub's RPC; no process or timer
  const restored = new Agents(f.hub, f.options), a = restored.agent(f.agent.id);
  assert.equal(a.codexLabel.state, 'pending');
  await restored.labelCodexThread(a); assert.equal(a.codexLabel.attempts, 1);
  f.time(2020); await restored.labelCodexThread(a);
  assert.equal(a.codexLabel.state, 'set'); assert.equal(a.codexLabel.attempts, 2);
});

test('label calls are deduplicated and globally bounded without consuming deferred attempts', async t => {
  const f = fixture(t, { role: 'worker', ended: true, pending: false }); let finish, calls = 0;
  f.agents.labelThread = () => { calls++; return new Promise(resolve => { finish = resolve; }); };
  const other = { ...f.agent, id: 'ag_other', sessionId: 'codex:other', label: 'agenthub:worker:ag_other' };
  f.db.saveAgent(other); f.agents.agents.set(other.id, other);
  const first = f.agents.labelCodexThread(f.agent), duplicate = f.agents.labelCodexThread(f.agent);
  await Promise.resolve(); await f.agents.labelCodexThread(other); await f.agents.reconcile();
  assert.equal(calls, 1); assert.equal(other.codexLabel, undefined);
  finish({ ok: true }); await first; await duplicate;
  const second = f.agents.labelCodexThread(other); await Promise.resolve(); assert.equal(calls, 2);
  finish({ ok: true }); await second; assert.equal(other.codexLabel.attempts, 1);
});

test('late label results cannot mark a replacement session or attempt successful', async t => {
  const f = fixture(t, { role: 'worker', ended: true, pending: false }); let finish;
  f.agents.labelThread = () => new Promise(resolve => { finish = resolve; });
  const first = f.agents.labelCodexThread(f.agent); await Promise.resolve();
  f.agent.sessionId = 'codex:replacement'; f.agent.attemptId = 'at_replacement'; f.db.saveAgent(f.agent);
  finish({ ok: true }); await first;
  assert.equal(f.agent.codexLabel.state, 'pending'); assert.notEqual(f.agent.codexLabel.sessionId, f.agent.sessionId);
  f.agents.labelThread = async () => ({ ok: true });
  await f.agents.labelCodexThread(f.agent);
  assert.equal(f.agent.codexLabel.state, 'set'); assert.equal(f.agent.codexLabel.sessionId, 'codex:replacement'); assert.equal(f.agent.codexLabel.attempts, 1);
});

for (const runtime of ['claude', 'codex']) test(`${runtime}: HTTP hook identity survives same-payload dedup and fences former processes`, async t => {
  const f = fixture(t, { runtime, pid: 101, pending: false });
  f.db.persist({ sessions: { [f.s.id]: f.s }, runs: {}, alerts: [], repos: [], digest: null, msgSeq: 0 }); f.close();
  const H = await startHub({ home: f.root, env: { PATH: '/usr/bin:/bin', AGENTHUB_AGENT_RECONCILE_SECONDS: '60', AGENTHUB_CODEX_DISCOVER_DAYS: '0' } });
  f.inventory.processes.push({ pid: H.child.pid, state: 'running' }); f.record();
  try {
    assert.equal((await H.hook(runtime, f.s.sessionId, 'SessionStart', { source: 'resume', hub_env: f.hook('SessionStart', 101).hub_env })).status, 200);
    assert.equal((await H.hook(runtime, f.s.sessionId, 'SessionStart', { source: 'resume', hub_env: f.hook('SessionStart', 202).hub_env })).status, 200);
    const before = (await H.api(`/api/sessions/${f.s.id}`)).body;
    assert.ok(before.duplicates >= 1, 'the repeated payload reached hook deduplication');
    assert.equal((await H.api(`/api/agents/${f.agent.id}`)).body.attempt.pid, 202);
    assert.equal((await H.hook(runtime, f.s.sessionId, 'SessionStart', { source: 'resume' })).status, 200);
    const db = new DatabaseSync(path.join(f.root, 'hub/state.db'), { readOnly: true });
    try { assert.equal(JSON.parse(db.prepare('SELECT data FROM agents WHERE id = ?').get(f.agent.id).data).externalObservation.ambiguous, true, 'PID-less duplicate still records the unidentified restart'); }
    finally { db.close(); }
    for (const event of ['SessionEnd', 'SessionStart']) {
      const r = await H.hook(runtime, f.s.sessionId, event, { hub_env: f.hook(event, 101).hub_env });
      assert.equal(r.status, 400); assert.equal(r.body.code, 'external_process_mismatch');
    }
    const after = (await H.api(`/api/sessions/${f.s.id}`)).body;
    for (const field of ['pid', 'status', 'lastEventAt', 'endedAt']) assert.equal(after[field], before[field], field);
    assert.equal(after.pid, 202);
  } finally { await H.stop(); f.inventory.processes[0].state = 'exited'; f.record(); }
});

test('a real hub retains one liveness alert per unknown episode and reopens visibility after resolution', async t => {
  const f = fixture(t, { runtime: 'claude' });
  f.db.persist({ sessions: { [f.s.id]: f.s }, runs: {}, alerts: [], repos: [], digest: null, msgSeq: 0 }); f.close();
  const H = await startHub({ home: f.root, env: { PATH: '/usr/bin:/bin', AGENTHUB_AGENT_RECONCILE_SECONDS: '0.1', AGENTHUB_CODEX_DISCOVER_DAYS: '0' } });
  f.inventory.processes.push({ pid: H.child.pid, state: 'running' }); f.record();
  f.cleanups.push(async () => { await H.stop(); f.inventory.processes.find(p => p.pid === H.child.pid).state = 'exited'; f.record(); });
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', 'claude-readiness-fixture'], { cwd: f.root, detached: true, stdio: 'ignore' });
  const closed = new Promise(resolve => child.once('close', resolve));
  f.inventory.processes.push({ pid: child.pid, group: child.pid, state: 'running' }); f.record();
  f.cleanups.push(async () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    await closed;
    assert.throws(() => process.kill(-child.pid, 0), error => error.code === 'ESRCH');
    f.inventory.processes.find(p => p.pid === child.pid).state = 'verified-absent'; f.record();
  });
  const active = state => state.alerts.filter(a => a.key?.startsWith(`agent-liveness:${f.agent.id}:`) && !a.resolved);
  let state = await H.until(s => active(s).length === 1);
  assert.equal(active(state).length, 1); const firstKey = active(state)[0].key;
  await H.hook('claude', f.s.sessionId, 'SessionStart', { prompt: 'known process', hub_env: { CLAUDE_PID: String(child.pid) } });
  state = await H.until(s => s.agents.find(a => a.id === f.agent.id)?.liveness?.state === 'live');
  assert.equal(state.agents.find(a => a.id === f.agent.id).liveness.state, 'live'); assert.equal(active(state).length, 0);
  await H.hook('claude', f.s.sessionId, 'SessionStart', { prompt: 'unidentified restart' });
  state = await H.until(s => active(s).length === 1);
  assert.equal(active(state).length, 1); assert.notEqual(active(state)[0].key, firstKey);
  const a = (await H.api(`/api/agents/${f.agent.id}`)).body;
  assert.equal(a.attempt.kind, 'external'); assert.equal(a.pending, 1);
  assert.equal(state.alerts.filter(a => a.key === firstKey && a.resolved).length, 1, 'resolved episode remains in history');
});
