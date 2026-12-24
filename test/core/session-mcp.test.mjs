// The session collaboration tools of the MCP bridge (docs/mcp-tools.md). First what each one asks of the hub, against a
// recording stand-in; then a real hub and one real bridge process that several conversations share, as an installed MCP
// server is shared. Conversations are hook calls: no provider runs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TOOLS, HubClient, callTool } from '../../mcp/agenthub-mcp.mjs';
import { startHub, sleep } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROOF = 'agenthub-proof:AAAAAAAAAAAAmy1eoax3.BBBBBBBBBBBBBBBBBBBBBB';
const proofIn = (text) => String(text).match(/"(agenthub-proof:[A-Za-z0-9_.-]+)"/)?.[1];
const ticketIn = (text) => String(text).match(/"(agenthub-bootstrap:[A-Za-z0-9_.-]+)"/)?.[1];

// ------------------------------------------------------------------ what each tool asks of the hub
const recorder = (answer = { status: 200, body: { ok: true } }) => { const calls = []; return { calls, request: async (method, p, options = {}) => { calls.push({ method, path: p.replace(/\?$/, ''), ...options }); return answer; } }; };
const code = { repo: '/work/shop', branch: 'fix', base: 'main', commit: 'abc123' };
const COLLABORATION = [
  ['agenthub_session_find', { name: 'Security Review', limit: 5 }, 'POST', '/api/collab/find', { name: 'Security Review', limit: 5 }],
  ['agenthub_session_assign', { requestId: 'r1', target: { name: 'Security Review' }, role: 'review', task: 'Look at it.', code, cwd: '/work/shop', new: true }, 'POST', '/api/collab/assignments', { requestId: 'r1', target: { name: 'Security Review' }, role: 'review', task: 'Look at it.', code, cwd: '/work/shop', new: true }],
  ['agenthub_session_send', { assignmentId: 'sa1', requestId: 'r2', kind: 'result', text: 'Done.', replyTo: 'sd1' }, 'POST', '/api/collab/assignments/sa1/messages', { requestId: 'r2', kind: 'result', text: 'Done.', replyTo: 'sd1' }],
  ['agenthub_session_send', { assignmentId: '../../agents/spawn?x=', requestId: 'r2', kind: 'update', text: 'x' }, 'POST', '/api/collab/assignments/..%2F..%2Fagents%2Fspawn%3Fx%3D/messages', { requestId: 'r2', kind: 'update', text: 'x' }],
  ['agenthub_session_release', { assignmentId: 'sa1', requestId: 'r3', reason: 'finished' }, 'POST', '/api/collab/assignments/sa1/release', { requestId: 'r3', reason: 'finished' }],
  ['agenthub_agent_receive', { assignmentId: 'sa1', after: 'sd1' }, 'GET', '/api/collab/inbox?assignmentId=sa1&after=sd1', undefined],
  ['agenthub_agent_status', { assignmentId: 'sa1' }, 'GET', '/api/collab/assignments?assignmentId=sa1', undefined],
  ['agenthub_agent_acknowledge', { deliveryId: 'sd1' }, 'POST', '/api/collab/deliveries/sd1/acknowledge', {}],
  ['agenthub_agent_acknowledge', { deliveryId: 'sd1', text: 'as received' }, 'POST', '/api/collab/deliveries/sd1/acknowledge', { text: 'as received' }],
];

test('each collaboration tool names its conversation by proof or handle, and a proof goes alone', async () => {
  for (const [tool, args, method, p, body] of COLLABORATION) {
    for (const [identity, sent] of [[{ proof: PROOF }, { proof: PROOF }], [{ handle: 'h' }, { handle: 'h' }], [{ proof: PROOF, handle: 'from before a compaction' }, { proof: PROOF }]]) {
      const hub = recorder(); const r = await callTool(hub, tool, { ...args, ...identity });
      assert.equal(r.isError, undefined, `${tool}: ${JSON.stringify(r.structuredContent)}`);
      assert.deepEqual(hub.calls, [{ method, path: p, ...sent, body }], `${tool} with ${Object.keys(identity)}`);
      assert.equal(JSON.stringify([p, body ?? null]).includes(PROOF), false, 'a proof is a header, never part of an address or a body');
    }
    const hub = recorder(); const r = await callTool(hub, tool, args);
    assert.deepEqual([r.isError, r.structuredContent.code, r.structuredContent.status, hub.calls.length], [true, 'identity_required', 401, 0], tool);
    assert.match(r.structuredContent.error, /newest \[agenthub\] line/, 'the refusal says where a proof is found');
  }
});

test('receive, status and acknowledge ask about an agent as before when only a handle is given', async () => {
  for (const [tool, args, method, p, body] of [
    ['agenthub_agent_receive', {}, 'GET', '/api/agents/inbox', undefined], ['agenthub_agent_receive', { after: 'd1' }, 'GET', '/api/agents/inbox?after=d1', undefined],
    ['agenthub_agent_status', {}, 'GET', '/api/agents/me', undefined], ['agenthub_agent_status', { agentId: 'ag1' }, 'GET', '/api/agents/ag1', undefined],
    ['agenthub_agent_acknowledge', { deliveryId: 'd1', text: 'as received' }, 'POST', '/api/agents/deliveries/d1/acknowledge', { text: 'as received' }],
  ]) {
    const hub = recorder(); await callTool(hub, tool, { ...args, handle: 'h' });
    assert.deepEqual(hub.calls.map(({ proof, ...call }) => { assert.equal(proof, undefined); return call; }), [{ method, path: p, handle: 'h', body }], tool);
  }
  // Two different questions in one call, and an agent's delivery without what it takes, are refused before they reach the hub.
  for (const [tool, args, message] of [
    ['agenthub_agent_status', { proof: PROOF, agentId: 'ag1' }, /agentId asks about an agent/], ['agenthub_agent_status', { handle: 'h', assignmentId: 'sa1', agentId: 'ag1' }, /agentId asks about an agent/],
    ['agenthub_agent_acknowledge', { proof: PROOF, deliveryId: 'd1', text: 'x' }, /agenthub_agent_enroll with proof returns a new one/], ['agenthub_agent_acknowledge', { handle: 'h', deliveryId: 'd1' }, /text is required/],
    ['agenthub_agent_enroll', { requestId: 'r' }, /ticket is required/], ['agenthub_session_send', { proof: PROOF, assignmentId: 'sa1', requestId: 'r', kind: 'result' }, /text is required/],
  ]) {
    const hub = recorder(); const r = await callTool(hub, tool, args);
    assert.deepEqual([r.isError, r.structuredContent.code, hub.calls.length], [true, 'invalid_arguments', 0], tool); assert.match(r.structuredContent.error, message);
  }
});

test('enrolling and connecting tell the hub that this bridge has the collaboration tools; reconnecting sends the proof', async () => {
  const capabilities = ['instruction_read', 'session_links'];
  for (const [tool, args, p] of [['agenthub_agent_enroll', { ticket: 't', requestId: 'r' }, '/api/mcp/agent-enroll'], ['agenthub_agent_enroll', { proof: PROOF, requestId: 'r' }, '/api/mcp/agent-enroll'], ['agenthub_session_connect', { token: 't', requestId: 'r' }, '/api/mcp/connect']]) {
    const hub = recorder(); await callTool(hub, tool, args);
    assert.deepEqual(hub.calls, [{ method: 'POST', path: p, body: { ...args, capabilities } }]);
  }
});

test('a refusal keeps its code, status and details, and a lost connection says so', async () => {
  const r = await callTool(recorder({ status: 409, body: { error: '3 conversations are called "x"', code: 'ambiguous_target', candidates: [{ id: 'claude:1' }] } }), 'agenthub_session_assign', { proof: PROOF, requestId: 'r', target: { name: 'x' }, role: 'review', task: 't' });
  assert.deepEqual([r.isError, r.structuredContent], [true, { error: '3 conversations are called "x"', code: 'ambiguous_target', candidates: [{ id: 'claude:1' }], status: 409 }]);
  const gone = await callTool(new HubClient({ hubUrl: 'http://127.0.0.1:9', credential: 'x' }), 'agenthub_session_find', { proof: PROOF });
  assert.equal(gone.structuredContent.code, 'hub_unreachable'); assert.equal(JSON.stringify(gone).includes(PROOF), false);
  const garbled = await callTool(new HubClient({ hubUrl: 'http://127.0.0.1:9', credential: 'x' }), 'agenthub_session_find', { proof: `${PROOF}\n` });
  assert.equal(garbled.isError, true); assert.equal(JSON.stringify(garbled).includes(PROOF), false, 'a proof that is no valid header is not echoed either');
});

test('the tool list: every parameter is described where its name does not say it, and no tool offers a parameter the hub would not get', () => {
  const tools = TOOLS.filter((t) => t.name.startsWith('agenthub_session_') && !/connect|probe/.test(t.name));
  assert.deepEqual(tools.map((t) => t.name), ['agenthub_session_find', 'agenthub_session_assign', 'agenthub_session_send', 'agenthub_session_release']);
  for (const t of tools) {
    const { properties, required, additionalProperties } = t.inputSchema;
    assert.equal(additionalProperties, false);
    assert.match(properties.proof.description, /secret/); assert.ok(properties.handle.description);
    assert.equal(required.includes('proof') || required.includes('handle'), false, 'either will do, so neither is required by the schema');
    const sent = COLLABORATION.filter(([name]) => name === t.name).flatMap(([, args]) => Object.keys(args));
    if (t.name !== 'agenthub_session_find') assert.deepEqual(Object.keys(properties).filter((k) => !['proof', 'handle'].includes(k) && !sent.includes(k)), [], `${t.name}: untested parameters`);
  }
});

// ------------------------------------------------------------------ a real hub and one bridge for several conversations
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-mcp-')));
const inventory = { task: 'session-mcp-tests', root, processes: [], liveHubUsed: false, liveProvidersUsed: false, cleanup: 'Stop the recorded hub and bridge processes, then remove this exact root.' };
const own = (pid) => { inventory.processes.push(pid); fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify(inventory, null, 2)); };
const closers = [];
after(async () => { for (const close of closers.reverse()) await close(); fs.rmSync(root, { recursive: true, force: true }); });

async function shared(name) {
  const home = path.join(root, name); const hubHome = path.join(home, 'hub');
  fs.mkdirSync(path.join(hubHome, 'mcp'), { recursive: true });
  fs.writeFileSync(path.join(hubHome, 'mcp', 'client.token'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  const fx = { hubHome, H: null };
  const boot = async (port) => { fx.H = await startHub({ home, port }); own(fx.H.child.pid); };
  await boot(); const { port, base } = fx.H;
  fx.restart = async () => { await fx.H.stop(); await boot(port); };
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'), '--home', hubHome], env: { PATH: process.env.PATH, HOME: fx.H.fakeHome, AGENTHUB_URL: base }, stderr: 'pipe' });
  const mcp = new Client({ name: 'session-mcp-test', version: '1' }); await mcp.connect(transport); own(transport.pid);
  closers.push(async () => { await mcp.close(); await fx.H.stop(); });
  fx.instructions = mcp.getInstructions();
  fx.call = async (tool, args) => { const r = await mcp.callTool({ name: tool, arguments: args }); return { error: !!r.isError, body: r.structuredContent ?? JSON.parse(r.content[0].text) }; };
  fx.ok = async (tool, args) => { const r = await fx.call(tool, args); assert.equal(r.error, false, `${tool}: ${JSON.stringify(r.body)}`); return r.body; };
  fx.refused = async (tool, args, expected, status) => { const r = await fx.call(tool, args); assert.deepEqual([r.error, r.body.code, r.body.status], [true, expected, status], JSON.stringify(r.body)); return r.body; };
  /** One conversation that is open: hooks as its app fires them, and the proof its newest prompt carried. */
  fx.chat = async (agent, title) => {
    const id = crypto.randomUUID(); const c = { sid: `${agent}:${id}`, title }; let prompts = 0;
    c.hook = async (event, extra = {}) => { const r = await fx.H.hook(agent, id, event, { session_title: title, ...extra }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
    c.context = async (event, extra) => (await c.hook(event, extra)).hookSpecificOutput?.additionalContext || '';
    c.prompt = async () => { const text = await c.context('UserPromptSubmit', { prompt: `Go on (${prompts += 1}).` }); c.proof = proofIn(text); return text; }; // the hub answers a repeated event only once
    c.stop = (text = 'Done.') => c.hook('Stop', { last_assistant_message: text, stop_hook_active: false });
    await c.context('SessionStart', { source: 'startup' }); await c.prompt();
    return c;
  };
  return fx;
}
/** Everything the hub has stored, as text. */
const stored = (hubHome) => {
  const db = new DatabaseSync(path.join(hubHome, 'state.db'), { readOnly: true });
  try { return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => `${name}\n${db.prepare(`SELECT * FROM "${name}"`).all().map((r) => JSON.stringify(r)).join('\n')}`).join('\n\n'); } finally { db.close(); }
};
const settled = async (hubHome) => { let last = stored(hubHome); for (;;) { await sleep(700); const next = stored(hubHome); if (next === last) return next; last = next; } };

test('conversations that share one bridge find each other by name; a name three forks share picks none of them, and looking stores nothing', async () => {
  const fx = await shared('lookup');
  assert.match(fx.instructions, /agenthub_session_find/); assert.match(fx.instructions, /nothing is started in its place/);
  const work = await fx.chat('codex', 'Checkout work'); const forks = [];
  for (let i = 0; i < 3; i += 1) forks.push(await fx.chat('claude', 'Security Review'));
  for (const c of [work, ...forks]) await c.stop();
  await fx.ok('agenthub_session_find', { proof: work.proof }); // its first call also records that this conversation's connection works
  const before = await settled(fx.hubHome);

  const found = await fx.ok('agenthub_session_find', { proof: work.proof, name: 'security review' });
  assert.deepEqual([found.total, found.items.map((c) => c.id).sort()], [3, forks.map((c) => c.sid).sort()]);
  for (const c of found.items) assert.deepEqual([c.name, c.provider, c.self, c.assignments, typeof c.reach.label], ['Security Review', 'claude', false, [], 'string']);
  const refused = await fx.refused('agenthub_session_assign', { proof: work.proof, requestId: 'ask', target: { name: 'Security Review' }, role: 'review', task: 'Review the checkout.' }, 'ambiguous_target', 409);
  assert.deepEqual(refused.candidates.map((c) => c.id), found.items.map((c) => c.id));
  assert.equal((await fx.ok('agenthub_session_find', { proof: work.proof, id: forks[1].sid.slice(7, 15) })).items[0].id, forks[1].sid);
  assert.deepEqual((await fx.ok('agenthub_session_find', { proof: work.proof, provider: 'codex' })).items.map((c) => [c.name, c.self]), [['Checkout work', true]]);
  await fx.refused('agenthub_session_find', { proof: work.proof, status: 'busy' }, 'filter', 400);
  assert.equal(await settled(fx.hubHome), before, 'neither the lookups nor the refused request left anything behind');

  // The same bridge process speaks for another conversation as soon as that one's proof comes with the call.
  assert.deepEqual((await fx.ok('agenthub_session_find', { proof: forks[0].proof })).items.filter((c) => c.self).map((c) => c.id), [forks[0].sid]);
});

test('whoever does not prove a live conversation is refused with the reason', async () => {
  const fx = await shared('identity'); const other = await shared('another-hub');
  const c = await fx.chat('claude', 'Auth'); const stranger = await other.chat('claude', 'Auth');
  const find = (proof, expected, status) => fx.refused('agenthub_session_find', { proof }, expected, status);
  await fx.refused('agenthub_session_find', {}, 'identity_required', 401);
  await fx.refused('agenthub_session_find', { handle: 'agenthub-session:abc.def' }, 'unknown_handle', 401);
  await find(stranger.proof, 'proof_invalid', 403);
  await find(`${c.proof.slice(0, -1)}${c.proof.endsWith('A') ? 'B' : 'A'}`, 'proof_invalid', 403);
  const old = c.proof; const started = await c.context('SessionStart', { source: 'resume' });
  await find(old, 'proof_stale', 409);
  await fx.ok('agenthub_session_find', { proof: proofIn(started) });
  await c.hook('SessionEnd', { reason: 'other' });
  await find(proofIn(started), 'session_ended', 410);

  // None of the proofs rests in what the hub shows or stores about these conversations.
  const shown = JSON.stringify([(await fx.H.api('/api/state')).body, (await fx.H.api(`/api/sessions/${encodeURIComponent(c.sid)}`)).body]) + fx.H.log() + stored(fx.hubHome);
  for (const proof of [old, proofIn(started)]) assert.equal(shown.includes(proof), false);
});

test('a coordinator that lost its handle to a compaction gets it back through the bridge, also when the hub restarted in between', async () => {
  const fx = await shared('reconnect'); const c = await fx.chat('claude', 'Coordinator');
  const first = await fx.ok('agenthub_agent_enroll', { ticket: ticketIn(await c.prompt()), requestId: 'enroll' });
  const compacted = await c.context('SessionStart', { source: 'compact' });
  assert.match(compacted, new RegExp(`coordinator ${first.agent.id}`)); assert.equal(ticketIn(compacted), undefined);
  await fx.restart();

  const again = await fx.ok('agenthub_agent_enroll', { proof: proofIn(compacted), requestId: 'after-compaction' });
  assert.deepEqual([again.agent.id, again.reconnected, again.replayed], [first.agent.id, true, false]);
  assert.equal((await fx.ok('agenthub_agent_status', { handle: again.handle })).id, first.agent.id);
  await fx.refused('agenthub_agent_status', { handle: first.handle }, 'handle_revoked', 403);
  const lostAnswer = await fx.ok('agenthub_agent_enroll', { proof: proofIn(compacted), requestId: 'after-compaction' });
  assert.deepEqual([lostAnswer.replayed, lostAnswer.handle], [true, again.handle]);
  assert.deepEqual((await fx.H.api('/api/agents')).body.items.map((a) => a.id), [first.agent.id], 'no second coordinator');
  const plain = await fx.chat('codex', 'Plain');
  await fx.refused('agenthub_agent_enroll', { proof: plain.proof, requestId: 'promote' }, 'not_coordinator', 403);
});

test('two plain conversations use every collaboration tool in one exchange', async () => {
  const fx = await shared('exchange'); const asking = await fx.chat('codex', 'Checkout work'); const asked = await fx.chat('claude', 'Security Review');
  const receipt = await fx.ok('agenthub_session_assign', { proof: asking.proof, requestId: 'ask', target: { name: 'Security Review' }, role: 'review', task: 'Is the token check safe?' });
  assert.deepEqual([receipt.target.id, receipt.replayed], [asked.sid, false]);
  assert.equal(receipt.replyChannel.state, 'unverified', 'it has a proof, but has never used the tools');
  const [request] = (await fx.ok('agenthub_agent_receive', { proof: asked.proof })).items;
  assert.equal(request.id, receipt.deliveryId); assert.match(request.text, /Is the token check safe\?/);
  await fx.ok('agenthub_agent_acknowledge', { proof: asked.proof, deliveryId: request.id });
  const { assignmentId } = receipt;
  const answer = await fx.ok('agenthub_session_send', { proof: asked.proof, assignmentId, requestId: 'answer', kind: 'result', text: 'It is not: see line 4.', replyTo: request.id });
  const status = await fx.ok('agenthub_agent_status', { proof: asking.proof, assignmentId });
  assert.deepEqual([status.items.length, status.items[0].last.id, status.items[0].replyChannel.state], [1, answer.deliveryId, 'ready'], 'now it has proven that it can answer');
  const [result] = (await fx.ok('agenthub_agent_receive', { proof: asking.proof, assignmentId })).items; assert.match(result.text, /see line 4/);
  assert.deepEqual((await fx.ok('agenthub_session_find', { proof: asking.proof, name: 'Security' })).items[0].assignments.map((a) => [a.id, a.role, a.with.id]), [[assignmentId, 'review', asking.sid]]);
  assert.equal((await fx.ok('agenthub_session_release', { proof: asking.proof, assignmentId, requestId: 'end' })).state, 'released');
  await fx.refused('agenthub_session_send', { proof: asked.proof, assignmentId, requestId: 'more', kind: 'update', text: 'One more thing.' }, 'released', 409);
});

test('a flow role answers another conversation with its handle, only under that assignment, and with a proof once its run is over', async () => {
  const fx = await shared('flow-role'); const asking = await fx.chat('codex', 'Checkout work'); const asked = await fx.chat('claude', 'Security Review');
  const partner = await fx.chat('claude', 'Partner');
  const { assignmentId, deliveryId } = await fx.ok('agenthub_session_assign', { proof: asking.proof, requestId: 'ask', target: { id: asked.sid }, role: 'review', task: 'Is the token check safe?' });
  await fx.ok('agenthub_agent_receive', { proof: asked.proof, assignmentId }); // read before the run began

  const started = await fx.H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: asked.sid, b: partner.sid }, params: { task: 'Alternate on the parser.' }, artifacts: 'mcp' });
  assert.equal(started.status, 200, JSON.stringify(started.body)); const run = started.body;
  const token = JSON.stringify((await fx.H.api(`/api/sessions/${encodeURIComponent(asked.sid)}`)).body.outbox).match(/agenthub-enroll:[\w.-]+/)?.[0];
  const { handle, role } = await fx.ok('agenthub_session_connect', { token, requestId: 'connect' }); assert.equal(role, 'a');

  await fx.refused('agenthub_agent_receive', { handle }, 'not_agent', 403); // alone it asks for an agent's inbox, and a flow role is none
  assert.deepEqual((await fx.ok('agenthub_agent_receive', { handle, assignmentId })).items.map((d) => d.id), [deliveryId]);
  assert.deepEqual((await fx.ok('agenthub_agent_status', { handle, assignmentId })).items.map((a) => [a.id, a.target.id]), [[assignmentId, asked.sid]]);
  assert.equal((await fx.ok('agenthub_agent_acknowledge', { handle, deliveryId })).state, 'acknowledged');
  const answer = await fx.ok('agenthub_session_send', { handle, assignmentId, requestId: 'answer', kind: 'result', text: 'It is not: see line 4.', replyTo: deliveryId });
  assert.equal(answer.to, asking.sid);
  const during = (await fx.H.api(`/api/runs/${run.id}`)).body; assert.deepEqual([during.state, during.step], [run.state, run.step], 'the answer is no result of its step');

  await fx.H.api(`/api/runs/${run.id}/stop`, {});
  const after = await fx.call('agenthub_agent_status', { handle, assignmentId }); assert.equal(after.error, true, 'its handle ends with the run'); assert.match(after.body.code, /^(run_ended|handle_revoked)$/);
  await asked.prompt();
  assert.equal((await fx.ok('agenthub_agent_status', { proof: asked.proof, assignmentId })).items[0].last.id, answer.deliveryId);
});
