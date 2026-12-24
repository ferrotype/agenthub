import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Db } from '../../server/core/db.mjs';
import { Agents } from '../../server/core/delegation.mjs';
import { Identity } from '../../server/core/identity.mjs';
import { AgentBootstrap, TICKET_PREFIX } from '../../server/core/agent-bootstrap.mjs';
import { startHub } from '../helpers.mjs';

const ticketIn = text => String(text).match(/agenthub-bootstrap:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)?.[0];
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-bootstrap-'));
  fs.mkdirSync(path.join(root, 'mcp'));
  fs.writeFileSync(path.join(root, 'mcp', 'client.token'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'astra-bootstrap-tests', root, liveHubUsed: false, processes: [], sessions: ['claude:ordinary', 'codex:ordinary'], cleanup: 'Close fixture database and remove this exact root.' }));
  const db = new Db(path.join(root, 'state.db'));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const hub = { db, sessions: {}, runs: {}, alerts: [], extraRepos: [], msgSeq: 0, messageUpdates: new Map(), holds: new Map(), flows: { runOf: () => null }, log() {}, emit() {}, save() {}, releaseHold() {}, resolveAlerts() {}, noteMessage() {}, deliver: async () => assert.fail('self-enrollment must not deliver an enrollment prompt') };
  hub.agents = new Agents(hub, { launch: { home: root } });
  hub.mcp = new Identity(hub, { home: root });
  let now = Date.now();
  hub.bootstrap = new AgentBootstrap(hub, { clock: () => now, ttlMs: 1000 });
  const session = (runtime = 'claude') => hub.sessions[`${runtime}:ordinary`] ||= { id: `${runtime}:ordinary`, sessionId: 'ordinary', agent: runtime, cwd: root, status: 'working', statusSource: 'hook', hookSeen: true, createdAt: now, startedAt: now, lastEventAt: now, outbox: [], messages: [] };
  const hook = (s, event = 'SessionStart', pid = 123456) => {
    hub.bootstrap.observe(s, { hook_event_name: event, hub_env: { [s.agent === 'claude' ? 'CLAUDE_PID' : 'PPID']: String(pid) } });
    return ticketIn(hub.bootstrap.context(s));
  };
  const enroll = (ticket, requestId = 'enroll') => hub.bootstrap.enroll({ ticket, requestId, capabilities: ['instruction_read'] });
  return { root, db, hub, session, hook, enroll, advance: ms => { now += ms; } };
}

test('hook enrollment creates one coordinator atomically and only its exact request can replay the handle', t => {
  const f = fixture(t); const s = f.session(); const ticket = f.hook(s);
  const unused = ticketIn(f.hub.bootstrap.context(s));
  assert.ok(ticket?.startsWith(TICKET_PREFIX));
  assert.equal(f.hub.agents.list().length, 0, 'a ticket does not enroll automatically');
  const first = f.enroll(ticket);
  assert.equal(first.receipt.sessionId, s.id);
  assert.equal(first.receipt.agent.role, 'coordinator');
  assert.deepEqual(first.receipt.tasks, []);
  assert.equal(first.receipt.task, null);
  assert.deepEqual(first.receipt.clientCapabilities, ['instruction_read']);
  assert.match(first.receipt.instructions, /multiple concurrent/);
  assert.match(first.receipt.instructions, /agenthub_agent_peers/);
  assert.deepEqual(f.enroll(ticket), { receipt: first.receipt, replayed: true });
  assert.throws(() => f.enroll(ticket, 'other'), { code: 'already_used' });
  assert.throws(() => f.enroll(unused, 'copied-context'), { code: 'bootstrap_connected' });
  assert.equal(f.hook(s, 'UserPromptSubmit'), undefined);
  assert.equal(f.hub.agents.list().length, 1);
  assert.equal(f.db.attemptsOf(first.receipt.agent.id).length, 1);
  assert.equal(f.db.sessionHandles(s.id).length, 1);
  assert.equal(s.messages.length, 0, 'no bootstrap secret is archived');
  assert.equal(JSON.stringify(s).includes(ticket), false);
  assert.equal(JSON.stringify(s).includes(first.receipt.handle), false);
});

test('ticket tampering, unknown hooks, caller-selected identity and expiry are refused', t => {
  const f = fixture(t); const s = f.session(); const ticket = f.hook(s);
  const changed = ticket.slice(0, -1) + (ticket.endsWith('a') ? 'b' : 'a');
  assert.throws(() => f.enroll(changed), { code: 'bootstrap_ticket' });
  assert.throws(() => f.enroll(null), { code: 'bootstrap_ticket' });
  assert.throws(() => f.hub.bootstrap.enroll({ ticket, requestId: 'x', sessionId: 'codex:someone-else' }), { code: 'bootstrap_ticket' });
  assert.throws(() => f.enroll(ticket, ''), { code: 'request_id' });
  f.advance(1001);
  assert.throws(() => f.enroll(ticket), { code: 'bootstrap_expired' });
  assert.equal(f.hub.agents.list().length, 0);
});

test('session end, PID change and start replace ticket generations; revocation outranks replay', t => {
  const f = fixture(t); const s = f.session();
  const first = f.hook(s);
  f.hook(s, 'SessionEnd');
  assert.throws(() => f.enroll(first), { code: 'bootstrap_generation' });
  assert.equal(f.hook(s, 'PostToolUse'), undefined, 'an old tool hook cannot reopen an ended generation');
  const second = f.hook(s, 'UserPromptSubmit');
  const third = f.hook(s, 'UserPromptSubmit', 123457);
  assert.throws(() => f.enroll(second), { code: 'bootstrap_generation' });
  const fourth = f.hook(s, 'SessionStart', 123457);
  assert.throws(() => f.enroll(third), { code: 'bootstrap_generation' });
  const receipt = f.enroll(fourth).receipt;
  f.advance(1001);
  assert.equal(f.enroll(fourth).receipt.handle, receipt.handle, 'lost-response retry remains valid after ticket expiry');
  f.hub.mcp.revokeAgent(f.hub.agents.agent(receipt.agent.id), 'owner reissue');
  assert.throws(() => f.enroll(fourth), { code: 'handle_revoked' });
});

for (const runtime of ['claude', 'codex']) test(`${runtime} hooks suppress tickets while connected and restore them after revocation or attempt replacement`, t => {
  const f = fixture(t), s = f.session(runtime);
  const first = f.enroll(f.hook(s)).receipt;
  for (const event of ['UserPromptSubmit', 'SessionStart', 'UserPromptSubmit']) {
    assert.equal(f.hook(s, event), undefined, `${event} must not expose another bearer ticket`);
    assert.equal(f.hub.mcp.resolve(first.handle).agentId, first.agent.id);
  }
  const a = f.hub.agents.agent(first.agent.id);
  f.hub.mcp.revokeAgent(a, 'fixture revocation');
  const renewed = f.enroll(f.hook(s, 'UserPromptSubmit'), 'renewed').receipt;
  assert.equal(renewed.agent.id, first.agent.id);
  assert.notEqual(renewed.handle, first.handle);
  const previousAttempt = f.hub.agents.current(a);
  const currentAgent = f.hub.agents.agent(a.id);
  currentAgent.attemptId = `${a.attemptId}-replacement`;
  f.db.tx(() => {
    f.db.updateAttempt(previousAttempt.id, { state: 'superseded' });
    f.db.insertAttempt({ ...previousAttempt, id: currentAgent.attemptId, launchId: 'replacement-launch', pid: 123457 });
    f.hub.agents.save(currentAgent);
  });
  assert.throws(() => f.hub.mcp.resolve(renewed.handle), { code: 'attempt_superseded' });
  const replaced = f.enroll(f.hook(s, 'UserPromptSubmit', 123457), 'replaced').receipt;
  assert.equal(replaced.agent.id, first.agent.id);
  assert.notEqual(replaced.handle, renewed.handle);
  assert.equal(f.hook(s, 'UserPromptSubmit', 123457), undefined);
  assert.equal(f.hub.agents.list().length, 1);
});

test('helper, worker, flow-role and ended sessions cannot self-promote', t => {
  const f = fixture(t); const s = f.session(); const ticket = f.hook(s);
  for (const field of ['helper', 'appHelper']) {
    s[field] = true;
    assert.equal(f.hub.bootstrap.context(s), null);
    assert.throws(() => f.enroll(ticket), { code: 'bootstrap_ineligible' });
    delete s[field];
  }
  s.status = 'ended'; assert.throws(() => f.enroll(ticket), { code: 'bootstrap_ineligible' }); s.status = 'working';
  f.hub.flows.runOf = () => ({ id: 'flow' });
  assert.throws(() => f.enroll(ticket), { code: 'bootstrap_ineligible' });
  f.hub.flows.runOf = () => null;
  const a = { id: 'ag-worker', role: 'worker', sessionId: s.id, state: 'working' };
  f.hub.agents.agents.set(a.id, a); s.agentId = a.id;
  assert.equal(f.hub.bootstrap.context(s), null, 'a live worker\'s prompts carry nothing');
  a.state = 'ended';
  // Its conversation goes on as an ordinary one and can answer other conversations. That is all: neither secret enrolls it.
  const context = f.hub.bootstrap.context(s), proof = context.match(/"(agenthub-proof:[\w.-]+)"/)?.[1];
  assert.equal(ticketIn(context), undefined);
  assert.equal(context.split('\n').length, 1); assert.doesNotMatch(context, /agent_enroll/);
  for (const state of ['ended', 'working']) {
    a.state = state;
    assert.throws(() => f.enroll(ticket), { code: 'bootstrap_ineligible' }, 'even a terminal worker cannot promote itself');
    assert.throws(() => f.hub.bootstrap.enroll({ proof, requestId: 'promote' }), { code: 'not_coordinator' }, `nor can a worker that is ${state} do it with its proof`);
  }
  assert.equal(f.hub.agents.list().filter(x => x.role === 'coordinator').length, 0);
});

test('stop immediately fences old tickets; a fresh human turn can create a new coordinator', async t => {
  const f = fixture(t); const s = f.session(); const ticket = f.hook(s);
  const before = f.enroll(ticket).receipt;
  // No real external process belongs to this disposable fixture.
  f.db.updateAttempt(f.hub.agents.agent(before.agent.id).attemptId, { pid: null });
  await f.hub.agents.stop(before.agent.id, 'fixture owner stop');
  assert.throws(() => f.enroll(ticket), { code: 'bootstrap_generation' });
  assert.equal(f.hook(s, 'PostToolUse'), undefined);
  const fresh = f.hook(s, 'UserPromptSubmit');
  const after = f.enroll(fresh, 'fresh').receipt;
  assert.notEqual(after.agent.id, before.agent.id);
  assert.equal(after.sessionId, before.sessionId);
  assert.throws(() => f.enroll(ticket), { code: 'bootstrap_generation' });
});

test('failed coordinator enrollment rolls back agent, attempt, handle, receipt and session attachment', t => {
  const f = fixture(t); const s = f.session(); const ticket = f.hook(s);
  const original = f.db.insertHandle;
  f.db.insertHandle = () => { throw new Error('fixture handle persistence failure'); };
  assert.throws(() => f.enroll(ticket), /fixture handle persistence failure/);
  assert.equal(f.hub.agents.list().length, 0);
  assert.equal(f.hub.agents.sessionAgents.size, 0);
  assert.equal(f.db.agents().length, 0);
  assert.equal(s.agentId, undefined);
  assert.equal(f.db.sessionHandles(s.id).length, 0);
  f.db.insertHandle = original;
  assert.equal(f.enroll(ticket).replayed, false);
});

test('existing owner enrollment replays its connection and suppresses bootstrap tickets', async t => {
  const f = fixture(t); const s = f.session(); f.hook(s);
  let delivered;
  f.hub.deliver = async (_id, message) => { delivered = message.text; return 'outbox-next-prompt'; };
  await f.hub.agents.enroll({ sessionId: s.id });
  const token = delivered.match(/agenthub-enroll:[A-Za-z0-9_.-]+/)[0];
  const first = f.hub.mcp.connect({ token, requestId: 'owner-connected', capabilities: ['instruction_read'] }).receipt;
  const legacy = { ...first }; delete legacy.instructions; delete legacy.tasks;
  f.db.tx(() => f.db.db.prepare('UPDATE enrollments SET receipt = ? WHERE id = ?').run(JSON.stringify(legacy), f.db.handle(first.handleId).enrollmentId));
  const reconnected = f.hub.mcp.connect({ token, requestId: 'owner-connected' }).receipt;
  assert.match(reconnected.instructions, /agenthub_agent_peers/);
  assert.deepEqual(reconnected.tasks, []);
  f.hub.deliver = async () => assert.fail('connected coordinator must not redeliver enrollment');
  assert.equal(f.hook(s, 'UserPromptSubmit'), undefined);
  assert.equal(f.hook(s, 'SessionStart'), undefined);
  assert.equal(f.db.sessionHandles(s.id).length, 1);
  assert.equal(f.hub.agents.list().length, 1);
  assert.equal(f.hub.mcp.resolve(first.handle).agentId, first.agent.id);
});

test('owner reissue invalidates used and unused hook tickets until a new user hook', async t => {
  const f = fixture(t); const s = f.session(); const used = f.hook(s);
  const unused = f.hook(s, 'UserPromptSubmit');
  const before = f.enroll(used).receipt;
  f.hub.deliver = async () => 'outbox-next-prompt';
  await f.hub.agents.enroll({ sessionId: s.id });
  assert.throws(() => f.hub.mcp.resolve(before.handle), { code: 'handle_revoked' });
  assert.throws(() => f.enroll(used), { code: 'bootstrap_generation' });
  assert.throws(() => f.enroll(unused, 'unused'), { code: 'bootstrap_generation' });
  assert.equal(f.hook(s, 'PostToolUse'), undefined, 'a late tool hook cannot restore enrollment authority');
  const fresh = f.hook(s, 'UserPromptSubmit');
  const after = f.enroll(fresh, 'new-user-turn').receipt;
  assert.equal(after.agent.id, before.agent.id);
  assert.notEqual(after.handle, before.handle);
  assert.equal(f.hub.agents.list().length, 1);
});

test('HTTP hooks bind both runtimes, keep secrets out of public state, and replay survives hub restart', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-bootstrap-http-'));
  const credential = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.join(root, 'hub', 'mcp'), { recursive: true });
  fs.writeFileSync(path.join(root, 'hub', 'mcp', 'client.token'), credential, { mode: 0o600 });
  const inventory = { task: 'astra-bootstrap-http-tests', root, liveHubUsed: false, sessions: [], processes: [], cleanup: 'Stop recorded hub PIDs, then remove this exact root.' };
  let H;
  const boot = async () => {
    H = await startHub({ home: root, env: { AGENTHUB_CODEX_DISCOVER_DAYS: '0' } });
    inventory.processes.push(H.child.pid); fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify(inventory));
  };
  t.after(async () => { await H?.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await boot();
  const enroll = async (ticket, requestId) => {
    const r = await fetch(`${H.base}/api/mcp/agent-enroll`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify({ ticket, requestId, capabilities: ['instruction_read'] }) });
    return { status: r.status, body: await r.json() };
  };
  const receipts = [];
  for (const runtime of ['claude', 'codex']) {
    const sid = `${runtime}-ordinary`; inventory.sessions.push(`${runtime}:${sid}`);
    const r = await H.hook(runtime, sid, 'SessionStart', { source: 'startup' });
    const ticket = ticketIn(r.body.hookSpecificOutput?.additionalContext); assert.ok(ticket);
    const connected = await enroll(ticket, runtime);
    assert.equal(connected.status, 200, JSON.stringify(connected.body));
    assert.equal(connected.body.sessionId, `${runtime}:${sid}`);
    const state = JSON.stringify((await H.api('/api/state')).body);
    const detail = JSON.stringify((await H.api(`/api/sessions/${runtime}:${sid}`)).body);
    for (const text of [state, detail, H.log()]) {
      assert.equal(text.includes(ticket), false);
      assert.equal(text.includes(connected.body.handle), false);
      assert.equal(text.includes('agent-bootstrap.signing-key'), false);
    }
    receipts.push({ runtime, ticket, body: connected.body });
  }
  await H.stop(); await boot();
  for (const { runtime, ticket, body } of receipts) {
    const retried = await enroll(ticket, runtime);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.handle, body.handle);
    assert.equal(retried.body.agent.id, body.agent.id);
    assert.equal(retried.body.replayed, true);
  }
});

test('replayed enrollment refreshes board guidance without changing the handle or task receipt', t => {
  const f = fixture(t), ticket = f.hook(f.session());
  const first = f.enroll(ticket).receipt;
  assert.match(first.instructions, /agenthub_board_list/);
  f.hub.boardsEnabled = false;
  const off = f.enroll(ticket);
  assert.equal(off.replayed, true);
  assert.equal(off.receipt.handle, first.handle);
  assert.deepEqual(off.receipt.tasks, first.tasks);
  assert.doesNotMatch(off.receipt.instructions, /agenthub_board_/);
  assert.ok(!off.receipt.operations.some(op => op.startsWith('board_')));
  assert.ok(off.receipt.operations.includes('agent_spawn'));
  f.hub.boardsEnabled = true;
  assert.deepEqual(f.enroll(ticket).receipt, first);
});

test('the hook text stays short: every prompt of every eligible session carries it', t => {
  const f = fixture(t);
  const id = 'claude:5b1f6c1e-8f0a-4c3e-9d2b-7a6e5d4c3b2a'; // a real session id is this long
  const s = f.hub.sessions[id] = { ...f.session(), id, sessionId: id.slice(7) };
  f.hub.bootstrap.observe(s, { hook_event_name: 'SessionStart', hub_env: { CLAUDE_PID: '123456' } });
  const text = f.hub.bootstrap.context(s), ticket = ticketIn(text);
  // Two purposes, two lines, and nothing else: the ticket as before, and the proof in much less.
  const [enrollment, identity, ...more] = text.split('\n');
  assert.deepEqual(more, []);
  assert.ok(enrollment.length <= 340, `the enrollment line adds ${enrollment.length} characters`);
  assert.ok(identity.length <= 215, `the proof line adds ${identity.length} characters`);
  assert.ok(ticket.length <= 180, `the ticket is ${ticket.length} characters`);
  assert.ok(identity.match(/"(agenthub-proof:[^"]+)"/)[1].length <= 60, 'the proof does not carry the session id');
  assert.match(text, /agenthub_agent_enroll/);
  assert.equal(f.enroll(ticket).receipt.sessionId, id);
  const connected = f.hub.bootstrap.context(s);
  assert.equal(connected.split('\n').length, 1); assert.ok(connected.length <= 290, `a connected coordinator's prompts carry ${connected.length} characters`);
  assert.throws(() => f.enroll(`${TICKET_PREFIX}${Buffer.from(JSON.stringify({ v: 1, id: 'x', sessionId: id, expiresAt: Date.now() + 1000 })).toString('base64url')}.${'a'.repeat(22)}`), { code: 'bootstrap_ticket' });
});
