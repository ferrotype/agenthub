import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Db } from '../../server/core/db.mjs';
import { Agents, canonical, renderDelivery } from '../../server/core/delegation.mjs';
import { startHub } from '../helpers.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-review-hook-recovery-'));
const inventory = { task: 'agenthub-review-hook-recovery', root, liveHubUsed: false, paths: [], processes: [], sessions: [], cleanup: 'Stop only recorded test hubs, close fixture databases, then remove this exact root.' };
const record = () => fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify(inventory, null, 2));
record();
after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(runtime, { pending = false, kind = 'resume', attemptState = 'registered' } = {}) {
  const dir = fs.mkdtempSync(path.join(root, `${runtime}-`));
  inventory.paths.push(dir); record();
  const db = new Db(path.join(dir, 'hub', 'state.db'));
  const t = Date.now();
  const agent = { id: `ag_hook_${runtime}`, runtime, role: 'coordinator', ownerId: 'owner', delegatedBy: null, sessionId: `${runtime}:hook-recovery`, cwd: dir, model: null, label: `agenthub:coordinator:ag_hook_${runtime}`, state: 'working', createdAt: t, endedAt: null, attemptId: `at_current_${runtime}`, history: [] };
  const worker = { ...agent, id: `ag_worker_${runtime}`, role: 'worker', delegatedBy: agent.id, sessionId: null, label: `agenthub:worker:ag_worker_${runtime}`, attemptId: null, state: 'ended' };
  const attempt = { id: agent.attemptId, agentId: agent.id, kind, launchId: `current-launch-${runtime}`, state: attemptState, reservedAt: t, startedAt: t, registeredAt: attemptState === 'registered' ? t : null };
  const oldAttempt = { ...attempt, id: `at_old_${runtime}`, kind: 'launch', launchId: `old-launch-${runtime}`, state: 'superseded', reservedAt: t - 1000 };
  const task = { id: `t_hook_${runtime}`, workerId: worker.id, coordinatorId: agent.id, requestId: 'spawn', prompt: 'fixture task', state: 'open', createdAt: t };
  const session = { id: agent.sessionId, agent: runtime, agentId: agent.id, sessionId: 'hook-recovery', cwd: dir, status: 'working', statusSource: 'hook', createdAt: t, startedAt: t, lastEventAt: t, hookSeen: true, name: agent.label, messages: [], outbox: [], turns: 0, toolCalls: 0, muted: false };
  const delivery = { id: `d_hook_${runtime}`, toAgentId: agent.id, fromAgentId: worker.id, taskId: task.id, kind: 'result', text: 'durable result before dispatch', acceptedAt: t, attempts: [] };
  delivery.textHash = crypto.createHash('sha256').update(canonical(renderDelivery(delivery))).digest('hex');
  db.tx(() => {
    db.saveAgent(agent); db.saveAgent(worker); db.insertAttempt(oldAttempt); db.insertAttempt(attempt); db.insertTask(task);
    if (pending) db.insertDelivery(delivery);
  });
  db.persist({ sessions: { [session.id]: session }, runs: {}, alerts: [], repos: [], digest: null, msgSeq: 0 });
  inventory.sessions.push(session.id); record();
  return { dir, db, agent, worker, attempt, oldAttempt, task, session, delivery };
}

function stubHub(f) {
  const alerts = [], releases = [];
  return { db: f.db, sessions: { [f.session.id]: f.session }, holds: new Map(), mailboxes: new Map(), log() {}, emit() {}, save() {}, alerts, releases,
    alert(value) { alerts.push(value); }, resolveAlerts(filter) { for (const alert of alerts) if (filter(alert)) alert.resolved = true; },
    releaseHold(...args) { releases.push(args); }, mcp: { revokeAgent(a, reason) { f.db.revokeAgentCredentials(a.id, reason); } } };
}
const processAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function ownedProcess({ ignoreTerm = false, runtime = 'claude' } = {}) {
  const script = `${ignoreTerm ? "process.on('SIGTERM',()=>{});" : ''}process.stdout.write('ready');setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['-e', script, `${runtime}-test-worker`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  inventory.processes.push({ pid: child.pid, group: child.pid, state: 'running' }); record();
  await new Promise(resolve => child.stdout.once('data', resolve));
  return { child, closed };
}
async function stopOwned({ child, closed }) {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already absent */ }
  await closed;
  inventory.processes.find(p => p.pid === child.pid).state = 'exited'; record();
}

async function ownedGroupTail() {
  const descendant = "process.on('SIGTERM',()=>{});process.send('ready');setInterval(()=>{},1000);";
  const script = `const { spawn } = require('node:child_process');const c = spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:['ignore','ignore','ignore','ipc']});c.once('message',()=>{process.stdout.write(String(c.pid));c.disconnect();c.unref();});process.stdin.once('data',()=>process.exit(0));`;
  const child = spawn(process.execPath, ['-e', script, 'claude-test-group'], { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  inventory.processes.push({ pid: child.pid, group: child.pid, state: 'running' }); record();
  const descendantPid = await new Promise(resolve => child.stdout.once('data', data => resolve(Number(data.toString()))));
  inventory.processes.push({ pid: descendantPid, group: child.pid, state: 'running' }); record();
  return { child, closed, descendantPid };
}

async function stopGroupTail(proc) {
  await stopOwned(proc);
  const until = Date.now() + 2000;
  while (processAlive(proc.descendantPid) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(processAlive(proc.descendantPid), false, 'owned descendant was cleaned up');
  inventory.processes.find(p => p.pid === proc.descendantPid).state = 'exited'; record();
}

async function boot(f) {
  f.db.close();
  const H = await startHub({ home: f.dir, env: { PATH: '/usr/bin:/bin', CODEX_HOME: path.join(f.dir, 'codex'), CLAUDE_CONFIG_DIR: path.join(f.dir, 'claude'), AGENTHUB_AGENT_RECONCILE_SECONDS: '1', AGENTHUB_HOLD_SECONDS: '20' } });
  inventory.processes.push({ pid: H.child.pid, state: 'running' }); record();
  return H;
}
async function stop(H) {
  await H.stop();
  inventory.processes.find(p => p.pid === H.child.pid).state = 'exited'; record();
}

for (const runtime of ['claude', 'codex']) {
  test(`${runtime}: stale hooks cannot release a current hold, mutate the session, or drain its outbox`, async () => {
    const f = fixture(runtime), H = await boot(f);
    const current = { AGENTHUB_LAUNCH_ID: f.attempt.launchId };
    const stale = { AGENTHUB_LAUNCH_ID: f.oldAttempt.launchId, CLAUDE_PID: '987654321', PPID: '987654321' };
    let held;
    try {
      held = H.hook(runtime, 'hook-recovery', 'Stop', { last_assistant_message: 'waiting', turn_id: 'current-hold', cwd: f.dir, hub_env: current });
      const state = await H.until(s => s.sessions.some(s => s.id === f.session.id && s.held));
      assert.equal(state.sessions.find(s => s.id === f.session.id).held, true);
      const before = (await H.api(`/api/sessions/${f.session.id}`)).body;
      for (const event of ['SessionEnd', 'Stop', 'UserPromptSubmit']) {
        const r = await H.hook(runtime, 'hook-recovery', event, { prompt: 'stale prompt', last_assistant_message: 'stale answer', cwd: '/invalid-stale-cwd', hub_env: stale });
        assert.equal(r.status, 400); assert.equal(r.body.code, 'attempt_superseded');
      }
      const unchanged = (await H.api(`/api/sessions/${f.session.id}`)).body;
      assert.equal(unchanged.held, true);
      for (const key of ['cwd', 'status', 'pid', 'lastEventAt', 'lastEvent']) assert.equal(unchanged[key], before[key], key);
      assert.deepEqual(unchanged.messages, before.messages);
      await H.api(`/api/sessions/${f.session.id}/release`, {}); await held; held = null;
      await H.hook(runtime, 'hook-recovery', 'UserPromptSubmit', { prompt: 'current work', cwd: f.dir, hub_env: current });
      await H.api(`/api/sessions/${f.session.id}/send`, { text: 'only the current attempt may receive this' });
      const queued = (await H.api(`/api/sessions/${f.session.id}`)).body;
      assert.equal(queued.outbox.length, 1);
      const r = await H.hook(runtime, 'hook-recovery', 'Stop', { last_assistant_message: 'stale outbox drain', hub_env: stale });
      assert.equal(r.status, 400);
      const after = (await H.api(`/api/sessions/${f.session.id}`)).body;
      assert.deepEqual(after.outbox, queued.outbox); assert.deepEqual(after.messages, queued.messages);
      const delivered = await H.hook(runtime, 'hook-recovery', 'Stop', { last_assistant_message: 'current answer', turn_id: 'current-drain', cwd: f.dir, hub_env: current });
      assert.equal(delivered.body.decision, 'block'); assert.match(delivered.body.reason, /only the current attempt/);
    } finally { await stop(H); if (held) await held.catch(() => {}); }
  });

  test(`${runtime}: resume registration rejects a different session/runtime and a missing managed launch id`, async () => {
    const f = fixture(runtime), H = await boot(f);
    try {
      let r = await H.hook(runtime, 'wrong-session', 'SessionStart', { hub_env: { AGENTHUB_LAUNCH_ID: f.attempt.launchId } });
      assert.equal(r.status, 400); assert.equal(r.body.code, 'session_mismatch');
      assert.equal((await H.api(`/api/sessions/${runtime}:wrong-session`)).status, 404);
      r = await H.hook(runtime === 'claude' ? 'codex' : 'claude', 'hook-recovery', 'SessionStart', { hub_env: { AGENTHUB_LAUNCH_ID: f.attempt.launchId } });
      assert.equal(r.status, 400); assert.equal(r.body.code, 'runtime_mismatch');
      r = await H.hook(runtime, 'hook-recovery', 'SessionEnd');
      assert.equal(r.status, 400); assert.equal(r.body.code, 'attempt_superseded');
      const a = (await H.api(`/api/agents/${f.agent.id}`)).body;
      assert.equal(a.sessionId, f.session.id); assert.equal(a.attempt.id, f.attempt.id);
      assert.equal((await H.api(`/api/sessions/${f.session.id}`)).body.status, 'working');
      // Sessions with no managed agent retain ordinary hook behavior.
      r = await H.hook(runtime, 'ordinary-session', 'SessionStart'); assert.equal(r.status, 200);
      r = await H.hook(runtime, 'ordinary-session', 'SessionEnd'); assert.equal(r.status, 200);
      // The correct attempt's terminal event still reaches the normal lifecycle.
      r = await H.hook(runtime, 'hook-recovery', 'SessionEnd', { hub_env: { AGENTHUB_LAUNCH_ID: f.attempt.launchId } }); assert.equal(r.status, 200);
      assert.equal((await H.api(`/api/sessions/${f.session.id}`)).body.status, 'ended');
    } finally { await stop(H); }
  });
}

test('a durable accepted delivery is redispatched to a still-running actor after restart without duplicate outbox entries', async () => {
  const f = fixture('claude', { pending: true }), H = await boot(f);
  try {
    const state = await H.until(s => s.sessions.find(s => s.id === f.session.id)?.pendingCount === 1);
    assert.equal(state.sessions.find(s => s.id === f.session.id).pendingCount, 1);
    const before = (await H.api(`/api/sessions/${f.session.id}`)).body;
    assert.equal(before.outbox[0].deliveryId, f.delivery.id);
    await new Promise(resolve => setTimeout(resolve, 1200)); // another reconcile must not enqueue it again
    const again = (await H.api(`/api/sessions/${f.session.id}`)).body;
    assert.equal(again.outbox.length, 1); assert.equal(again.messages.length, before.messages.length);
    const r = await H.hook('claude', 'hook-recovery', 'Stop', { last_assistant_message: 'ready', cwd: f.dir, hub_env: { AGENTHUB_LAUNCH_ID: f.attempt.launchId } });
    assert.equal(r.body.decision, 'block'); assert.match(r.body.reason, /durable result before dispatch/);
    const delivery = (await H.api(`/api/agents/${f.agent.id}/deliveries`)).body.items.find(d => d.id === f.delivery.id);
    assert.equal(delivery.state, 'injected'); assert.equal(delivery.attempts.at(-1).transport, 'outbox-at-stop');
    assert.ok(delivery.injectedAt); assert.equal(delivery.consumedAt, null);
    assert.equal((await H.api(`/api/agents/${f.agent.id}`)).body.attempt.id, f.attempt.id, 'no new process/resume was needed');
  } finally { await stop(H); }
});

test('a late process-exit callback cannot end or release the current attempt session', () => {
  const f = fixture('claude');
  try {
    f.db.tx(() => f.db.updateAttempt(f.oldAttempt.id, { state: 'registered' }));
    const releases = [];
    const hub = { db: f.db, sessions: { [f.session.id]: f.session }, log() {}, emit() {}, save() {}, releaseHold(...args) { releases.push(args); } };
    const agents = new Agents(hub);
    agents.onAttemptExit(f.oldAttempt.id, { code: 0, ms: 10, tail: '' });
    assert.equal(f.db.attempt(f.oldAttempt.id).state, 'exited');
    assert.equal(f.db.attempt(f.attempt.id).state, 'registered');
    assert.equal(f.session.status, 'working'); assert.deepEqual(releases, []);
  } finally { f.db.close(); }
});

test('a late exit cannot replace the current attempt identity with an older Codex thread', () => {
  const f = fixture('codex');
  try {
    const logFile = path.join(f.dir, 'old-attempt.jsonl');
    fs.writeFileSync(logFile, JSON.stringify({ type: 'thread.started', thread_id: 'old-thread' }) + '\n');
    f.agent.sessionId = null;
    f.db.tx(() => { f.db.saveAgent(f.agent); f.db.updateAttempt(f.oldAttempt.id, { state: 'registered', logFile }); });
    const hub = { db: f.db, sessions: {}, log() {}, emit() {}, save() {}, releaseHold() { assert.fail('no current session to release'); } };
    const agents = new Agents(hub);
    agents.onAttemptExit(f.oldAttempt.id, { code: 0, ms: 10, tail: '' });
    assert.equal(f.db.agent(f.agent.id).sessionId, null);
    assert.equal(f.db.attempt(f.attempt.id).state, 'registered');
  } finally { f.db.close(); }
});

test('an ambiguous reservation blocks replacement and can adopt its original late hook', async () => {
  const f = fixture('claude', { kind: 'launch', attemptState: 'reserved' });
  try {
    const hub = stubHub(f), agents = new Agents(hub, { launchTimeoutMs: 0 });
    const a = agents.agent(f.agent.id);
    let replacements = 0; agents.relaunch = async () => { replacements++; };
    await new Promise(resolve => setTimeout(resolve, 5));
    await agents.reconcile('test'); await agents.reconcile('test-repeat');
    assert.equal(replacements, 0); assert.equal(f.db.attempt(f.attempt.id).state, 'reserved');
    assert.equal(a.recovery.blocked, true); assert.equal(a.recovery.launchAttemptId, f.attempt.id); assert.equal(hub.alerts.length, 1);
    agents.onHook(f.session, { session_id: f.session.sessionId, hub_env: { AGENTHUB_LAUNCH_ID: f.attempt.launchId } });
    assert.equal(f.db.attempt(f.attempt.id).state, 'registered'); assert.equal(a.recovery.blocked, false);
    assert.equal(hub.alerts[0].resolved, true); assert.equal(f.db.attemptsOf(a.id).length, 2, 'only the seeded old/current attempts exist');
  } finally { f.db.close(); }
});

test('a confirmed spawn failure settles the launch instead of leaving an ambiguous reservation', async () => {
  const f = fixture('claude', { kind: 'launch', attemptState: 'reserved' });
  try {
    const agents = new Agents(stubHub(f), { launch: { logDir: path.join(f.dir, 'logs') } });
    const a = agents.agent(f.agent.id);
    a.cwd = path.join(f.dir, 'nonexistent-working-directory');
    a.spec = { agent: 'claude', cwd: a.cwd, permissionMode: 'dontAsk' };
    await assert.rejects(agents.launchAttempt(a, f.attempt, { prompt: 'must not run' }), /could not start claude/);
    assert.equal(a.state, 'failed'); assert.equal(f.db.attempt(f.attempt.id).state, 'exited');
    assert.equal(f.db.task(f.task.id).state, 'cancelled'); assert.equal(a.recovery?.launchAttemptId, undefined);
  } finally { f.db.close(); }
});

test('a replacement waits until a known process that ignores SIGTERM has exited', async () => {
  const f = fixture('claude', { kind: 'launch', attemptState: 'launching' });
  const proc = await ownedProcess({ ignoreTerm: true });
  try {
    f.worker.role = 'coordinator'; f.worker.delegatedBy = null; f.worker.state = 'registered';
    f.agent.role = 'worker'; f.agent.delegatedBy = f.worker.id;
    f.db.tx(() => {
      f.db.saveAgent(f.worker); f.db.saveAgent(f.agent);
      f.db.db.prepare('UPDATE agents SET role = ?, delegated_by = ? WHERE id = ?').run('worker', f.worker.id, f.agent.id);
      f.db.db.prepare('UPDATE agents SET role = ?, delegated_by = NULL WHERE id = ?').run('coordinator', f.worker.id);
      f.db.db.prepare('UPDATE agent_tasks SET worker_id = ?, coordinator_id = ? WHERE id = ?').run(f.agent.id, f.worker.id, f.task.id);
      f.db.updateAttempt(f.attempt.id, { pid: proc.child.pid });
    });
    const agents = new Agents(stubHub(f));
    agents.ownedProcesses.set(f.attempt.id, proc.child.pid); // this fixture owns the detached group
    agents.blockLaunch(agents.agent(f.agent.id), f.attempt, 'fixture prior ownership block');
    let replaced = false;
    agents.relaunch = async () => { assert.equal(processAlive(proc.child.pid), false, 'original process is gone before replacement'); replaced = true; };
    await agents.supersede(agents.agent(f.agent.id), f.db.attempt(f.attempt.id), 'test no hook', { kill: true });
    assert.equal(replaced, true); assert.equal(f.db.attempt(f.attempt.id).state, 'superseded');
    assert.equal(agents.agent(f.agent.id).recovery.blocked, false); assert.equal(agents.agent(f.agent.id).recovery.launchAttemptId, null);
  } finally { await stopOwned(proc); f.db.close(); }
});

test('a stop that wins during spawn terminates the late process without reviving the agent', async () => {
  const f = fixture('claude', { kind: 'launch', attemptState: 'reserved' });
  const proc = await ownedProcess();
  try {
    let resolveStart;
    const started = new Promise(resolve => { resolveStart = resolve; });
    const agents = new Agents(stubHub(f), { launch: { logDir: path.join(f.dir, 'logs') }, start: () => started });
    const a = agents.agent(f.agent.id); a.spec = { agent: 'claude', cwd: f.dir, permissionMode: 'dontAsk' };
    const launching = agents.launchAttempt(a, f.attempt, { prompt: 'must not keep running after stop' });
    await agents.stop(a.id);
    resolveStart({ pid: proc.child.pid, logFile: path.join(f.dir, 'late.log'), command: 'claude-test-worker' });
    assert.equal(await launching, null);
    assert.equal(processAlive(proc.child.pid), false); assert.equal(a.state, 'ended');
    assert.equal(f.db.attempt(f.attempt.id).pid, proc.child.pid); assert.equal(f.db.attempt(f.attempt.id).state, 'exited');
    assert.equal(a.recovery.blocked, false); assert.equal(a.recovery.launchAttemptId, null);
  } finally { await stopOwned(proc); f.db.close(); }
});

test('stopping an unknown launch retains its unresolved attempt and alert across reconcile', async () => {
  const f = fixture('claude', { kind: 'launch', attemptState: 'reserved' });
  try {
    const hub = stubHub(f), agents = new Agents(hub);
    const a = agents.agent(f.agent.id);
    const result = await agents.stop(a.id);
    assert.equal(result.agent.state, 'ended'); assert.equal(result.agent.attempt.state, 'reserved');
    assert.equal(a.recovery.blocked, true); assert.equal(a.recovery.launchAttemptId, f.attempt.id);
    await agents.reconcile('stopped reservation');
    // Recreate the registry from its durable records to cover a hub restart too.
    const restored = new Agents(hub); await restored.reconcile('restored stopped reservation');
    assert.equal(f.db.attempt(f.attempt.id).state, 'reserved');
    assert.equal(restored.agent(a.id).recovery.blocked, true);
    assert.equal(hub.alerts.length, 1); assert.notEqual(hub.alerts[0].resolved, true);
    assert.equal((await restored.stop(a.id)).already, true);
  } finally { f.db.close(); }
});

test('a known launch rejection resolves an owner stop that raced its reservation', async () => {
  const f = fixture('claude', { kind: 'launch', attemptState: 'reserved' });
  try {
    let rejectStart;
    const pending = new Promise((resolve, reject) => { rejectStart = reject; });
    const hub = stubHub(f), agents = new Agents(hub, { launch: { logDir: path.join(f.dir, 'logs') }, start: () => pending });
    const a = agents.agent(f.agent.id); a.spec = { agent: 'claude', cwd: f.dir, permissionMode: 'dontAsk' };
    const launching = agents.launchAttempt(a, f.attempt, { prompt: 'must not launch' });
    await agents.stop(a.id);
    assert.equal(a.recovery.blocked, true);
    rejectStart(new Error('fixture OS spawn rejected'));
    assert.equal(await launching, null);
    assert.equal(a.state, 'ended'); assert.equal(f.db.attempt(f.attempt.id).state, 'exited');
    assert.equal(a.recovery.blocked, false); assert.equal(a.recovery.launchAttemptId, null);
    assert.equal(hub.alerts[0].resolved, true);
  } finally { f.db.close(); }
});

for (const observedExit of [true, false]) {
  test(`${observedExit ? 'exit callback' : 'restart reconciliation'} waits for remaining process-group children before recovery`, async () => {
    const f = fixture('claude', { pending: true }), proc = await ownedGroupTail();
    try {
      f.db.tx(() => f.db.updateAttempt(f.attempt.id, { pid: proc.child.pid }));
      const hub = stubHub(f), agents = new Agents(hub);
      if (observedExit) agents.ownedProcesses.set(f.attempt.id, proc.child.pid);
      proc.child.stdin.end('exit'); await proc.closed;
      assert.equal(processAlive(proc.child.pid), false); assert.equal(processAlive(proc.descendantPid), true);
      const a = agents.agent(f.agent.id);
      if (observedExit) {
        agents.onAttemptExit(f.attempt.id, { code: 0, ms: 10, tail: '' });
        assert.equal(f.db.attempt(f.attempt.id).state, 'registered'); assert.equal(a.recovery.blocked, true);
        assert.equal(a.recovery.cleanupPending, true); assert.deepEqual(hub.alerts, [], 'routine child cleanup is not a failed launch');
      }
      let resumed = false;
      agents.resume = async () => { assert.equal(processAlive(proc.descendantPid), false, 'old task children cannot overlap recovery'); resumed = true; };
      await agents.reconcile('group tail');
      assert.equal(resumed, true); assert.equal(f.db.attempt(f.attempt.id).state, 'exited');
      assert.equal(f.db.attempt(f.attempt.id).exit.code, observedExit ? 0 : null, 'preserve a known clean leader exit');
      assert.notEqual(a.recovery?.blocked, true);
      assert.deepEqual(hub.alerts, [], 'successful cleanup does not raise a warning');
    } finally { await stopGroupTail(proc); f.db.close(); }
  });
}

test('the launcher receipt callback persists the process before its prompt is released', async () => {
  const f = fixture('claude', { kind: 'launch', attemptState: 'reserved' });
  try {
    let callbackUsed = false;
    const receipt = { pid: 987654320, logFile: path.join(f.dir, 'recorded.log'), command: 'claude-test-worker' };
    const agents = new Agents(stubHub(f), { launch: { logDir: path.join(f.dir, 'logs') }, start: async (command, options) => {
      assert.equal(typeof options.onSpawn, 'function');
      options.onSpawn(receipt); callbackUsed = true;
      assert.equal(f.db.attempt(f.attempt.id).pid, receipt.pid);
      assert.equal(f.db.attempt(f.attempt.id).state, 'launching');
      return receipt;
    } });
    const a = agents.agent(f.agent.id); a.spec = { agent: 'claude', cwd: f.dir, permissionMode: 'dontAsk' };
    await agents.launchAttempt(a, f.attempt, { prompt: 'fixture prompt' });
    assert.equal(callbackUsed, true);
  } finally { f.db.close(); }
});

for (const runtime of ['claude', 'codex']) {
  test(`${runtime}: a visible worker with an open task can continue by hand after its process exits`, async () => {
    const f = fixture(runtime, { kind: 'launch', attemptState: 'exited' }), proc = await ownedProcess({ runtime });
    f.agent.role = 'worker'; f.agent.delegatedBy = f.worker.id;
    f.worker.role = 'coordinator'; f.worker.delegatedBy = null; f.worker.state = 'registered';
    f.db.tx(() => {
      f.db.saveAgent(f.agent); f.db.saveAgent(f.worker);
      f.db.db.prepare('UPDATE agents SET role = ?, delegated_by = ? WHERE id = ?').run('worker', f.worker.id, f.agent.id);
      f.db.db.prepare('UPDATE agents SET role = ?, delegated_by = NULL WHERE id = ?').run('coordinator', f.worker.id);
      f.db.db.prepare('UPDATE agent_tasks SET worker_id = ?, coordinator_id = ? WHERE id = ?').run(f.agent.id, f.worker.id, f.task.id);
    });
    const H = await boot(f);
    const hub_env = runtime === 'claude' ? { CLAUDE_PID: String(proc.child.pid) } : { PPID: String(proc.child.pid) };
    try {
      // A lost SessionStart can be recovered by the first user prompt.
      let r = await H.hook(runtime, f.session.sessionId, 'UserPromptSubmit', { prompt: 'continue work', hub_env });
      assert.equal(r.status, 200); assert.match(r.body.hookSpecificOutput?.additionalContext || '', /agenthub_session_connect/, H.log());
      let a = (await H.api(`/api/agents/${f.agent.id}`)).body;
      assert.equal(a.role, 'worker'); assert.equal(a.task.id, f.task.id); assert.equal(a.task.state, 'open');
      assert.equal(a.attempt.kind, 'external'); assert.equal(a.attempt.pid, proc.child.pid);
      const attemptId = a.attempt.id;
      assert.equal((await H.hook(runtime, f.session.sessionId, 'SessionStart', { hub_env })).status, 200);
      assert.equal((await H.api(`/api/agents/${f.agent.id}`)).body.attempt.id, attemptId, 'duplicate/start hooks do not rotate again');
      await H.api(`/api/agents/${f.agent.id}/stop`, {});
      r = await H.hook(runtime, f.session.sessionId, 'UserPromptSubmit', { prompt: 'ordinary work after stopping enrollment', hub_env });
      assert.equal(r.status, 200); assert.equal(r.body.hookSpecificOutput, undefined);
      r = await H.hook(runtime, f.session.sessionId, 'SessionEnd', { hub_env: { AGENTHUB_LAUNCH_ID: f.attempt.launchId } });
      assert.equal(r.status, 400); assert.equal(r.body.code, 'attempt_superseded');
      a = (await H.api(`/api/agents/${f.agent.id}`)).body; assert.equal(a.state, 'ended'); assert.equal(a.attempt.id, attemptId);
    } finally { await stop(H); await stopOwned(proc); }
  });

  test(`${runtime}: stopping a managed enrollment permits ordinary hooks without reviving its agent`, async () => {
    const f = fixture(runtime, { attemptState: 'exited' }), H = await boot(f);
    try {
      assert.equal((await H.api(`/api/agents/${f.agent.id}/stop`, {})).status, 200);
      for (const event of ['SessionStart', 'UserPromptSubmit', 'SessionEnd']) {
        const r = await H.hook(runtime, f.session.sessionId, event, { prompt: 'ordinary work' });
        assert.equal(r.status, 200); assert.equal(r.body.hookSpecificOutput, undefined);
      }
      const stale = await H.hook(runtime, f.session.sessionId, 'SessionStart', { hub_env: { AGENTHUB_LAUNCH_ID: f.attempt.launchId } });
      assert.equal(stale.status, 400); assert.equal(stale.body.code, 'attempt_superseded');
      assert.equal((await H.api(`/api/agents/${f.agent.id}`)).body.state, 'ended');
    } finally { await stop(H); }
  });

  for (const pidKnown of [true, false]) {
    test(`${runtime}: rejected ${pidKnown ? 'identified' : 'PID-less'} manual activity blocks replacement across a restart`, async () => {
      const f = fixture(runtime, { pending: true }), proc = await ownedProcess({ runtime });
      const input = { session_id: f.session.sessionId, hook_event_name: 'UserPromptSubmit', hub_env: pidKnown ? (runtime === 'claude' ? { CLAUDE_PID: proc.child.pid } : { PPID: proc.child.pid }) : {} };
      try {
        const hub = stubHub(f), agents = new Agents(hub);
        assert.equal(agents.checkHook(runtime, input).code, 'attempt_superseded');
        assert.equal(f.session.status, 'working');
        f.db.tx(() => f.db.updateAttempt(f.attempt.id, { state: 'exited' }));
        const restored = new Agents(hub);
        let resumes = 0; restored.resume = async () => { resumes++; };
        await restored.reconcile('manual process present');
        assert.equal(resumes, 0); assert.equal(restored.agent(f.agent.id).liveness.state, 'unknown');
        await stopOwned(proc);
        await restored.reconcile('manual process gone');
        assert.equal(resumes, pidKnown ? 1 : 0, 'unknown identity needs explicit owner intervention');
      } finally { await stopOwned(proc); f.db.close(); }
    });
  }
}

test('terminal attempt state cannot authorize a takeover while its owned process group is alive', async () => {
  const f = fixture('claude', { attemptState: 'exited' }), proc = await ownedGroupTail();
  try {
    f.db.tx(() => f.db.updateAttempt(f.attempt.id, { pid: proc.child.pid }));
    const agents = new Agents(stubHub(f));
    const input = { session_id: f.session.sessionId, hook_event_name: 'SessionStart', hub_env: { CLAUDE_PID: process.pid } };
    assert.equal(agents.checkHook('claude', input).code, 'attempt_superseded', 'leader alive');
    proc.child.stdin.end('exit'); await proc.closed;
    assert.equal(agents.checkHook('claude', input).code, 'attempt_superseded', 'leader gone but child still alive');
  } finally { await stopGroupTail(proc); f.db.close(); }
});

test('manual takeover rolls back without publishing the new attempt or session index', () => {
  const f = fixture('claude', { attemptState: 'exited' });
  try {
    const hub = stubHub(f), agents = new Agents(hub), a = agents.agent(f.agent.id);
    const input = { session_id: f.session.sessionId, hook_event_name: 'SessionStart', hub_env: { CLAUDE_PID: process.pid } };
    assert.equal(agents.checkHook('claude', input), null);
    f.db.db.exec("CREATE TRIGGER reject_manual BEFORE INSERT ON agent_attempts BEGIN SELECT RAISE(ABORT, 'fixture rejected takeover'); END");
    assert.throws(() => agents.observeExternalSession(f.session, input), /fixture rejected takeover/);
    assert.equal(a.attemptId, f.attempt.id); assert.equal(f.db.agent(a.id).attemptId, f.attempt.id);
    assert.equal(f.db.attemptsOf(a.id).length, 2); assert.equal(agents.agentOfSession(f.session.id), a);
    assert.deepEqual(f.session.outbox, []);
  } finally { f.db.close(); }
});

test('manual activity observed during spawn prevents the managed prompt from being released', async () => {
  const f = fixture('claude', { kind: 'resume', attemptState: 'reserved' });
  try {
    let promptReleased = false;
    const input = { session_id: f.session.sessionId, hook_event_name: 'SessionStart', hub_env: { CLAUDE_PID: process.pid } };
    const agents = new Agents(stubHub(f), { launch: { logDir: path.join(f.dir, 'logs') }, start: async (command, options) => {
      assert.equal(agents.checkHook('claude', input).code, 'attempt_superseded');
      options.onSpawn({ pid: 987654320, logFile: path.join(f.dir, 'spawn.log'), command: 'claude-test' });
      promptReleased = true;
      assert.fail('the receipt callback must stop this launch');
    } });
    const a = agents.agent(f.agent.id); a.spec = { agent: 'claude', cwd: f.dir, permissionMode: 'dontAsk' };
    assert.equal(await agents.launchAttempt(a, f.attempt, { prompt: 'must stay private' }), null);
    assert.equal(promptReleased, false); assert.equal(f.db.attempt(f.attempt.id).state, 'exited');
    assert.match(f.db.attempt(f.attempt.id).exit.error, /manual continuation observed/);
    assert.equal(agents.manualContinuationPending(a), true);
  } finally { f.db.close(); }
});

test('session lookup is indexed, follows committed session changes and removes ended agents', () => {
  const f = fixture('codex');
  try {
    const agents = new Agents(stubHub(f)), a = agents.agent(f.agent.id);
    agents.agents.values = () => { throw new Error('must not scan agent history on hooks'); };
    assert.equal(agents.agentOfSession('codex:ordinary'), null); assert.equal(agents.agentOfSession(f.session.id), a);
    assert.throws(() => f.db.tx(() => { agents.save({ ...a, sessionId: 'codex:rolled-back' }); throw new Error('rollback'); }), /rollback/);
    assert.equal(agents.agentOfSession(f.session.id), a); assert.equal(agents.agentOfSession('codex:rolled-back'), null);
    a.sessionId = 'codex:new'; f.db.tx(() => agents.save(a));
    assert.equal(agents.agentOfSession(f.session.id), null); assert.equal(agents.agentOfSession(a.sessionId), a);
    a.state = 'ended'; f.db.tx(() => agents.save(a));
    assert.equal(agents.agentOfSession(a.sessionId), null); assert.equal(agents.sessionAgents.size, 0);
  } finally { f.db.close(); }
});

test('failed process-group cleanup raises one cleanup warning and prevents recovery', async () => {
  const f = fixture('claude', { pending: true }), proc = await ownedGroupTail();
  try {
    f.db.tx(() => f.db.updateAttempt(f.attempt.id, { pid: proc.child.pid }));
    const hub = stubHub(f), agents = new Agents(hub);
    proc.child.stdin.end('exit'); await proc.closed;
    agents.onAttemptExit(f.attempt.id, { code: 0 }); assert.equal(hub.alerts.length, 0);
    agents.terminateAttempt = async () => false;
    agents.resume = async () => assert.fail('no recovery before child cleanup');
    await agents.reconcile(); await agents.reconcile();
    assert.equal(hub.alerts.length, 1); assert.match(hub.alerts[0].title, /needs process cleanup/);
    assert.equal(agents.agent(f.agent.id).recovery.blocked, true);
  } finally { await stopGroupTail(proc); f.db.close(); }
});
