// Who is calling (docs/api.md: Session collaboration): the session proof a hook delivers, the caller behind a proof or a
// handle, the way back for an answer, and the coordinator that lost its handle. Real database, agents and identity over a
// stub hub; no process is started and no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Db } from '../../server/core/db.mjs';
import { Agents } from '../../server/core/delegation.mjs';
import { Identity, redactSecrets } from '../../server/core/identity.mjs';
import { AgentBootstrap, BOOTSTRAP_TTL_MS } from '../../server/core/agent-bootstrap.mjs';
import { BRIDGE_VERSION } from '../../mcp/agenthub-mcp.mjs';

const proofIn = (text) => String(text).match(/"(agenthub-proof:[A-Za-z0-9_.-]+)"/)?.[1];
const ticketIn = (text) => String(text).match(/"(agenthub-bootstrap:[A-Za-z0-9_.-]+)"/)?.[1];
const CAPABILITIES = ['instruction_read', 'session_links'];
/** What an open conversation is told to have its user do for the tools as they are installed now. */
const RECONNECT = { claude: 'open /mcp in this conversation when it is idle and choose Reconnect for agenthub', codex: 'restart the app this conversation runs in' };

function fixture(t, { installed = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-identity-'));
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'session-identity-tests', root, liveHubUsed: false, processes: [], cleanup: 'Close the fixture database and remove this exact root.' }));
  fs.mkdirSync(path.join(root, 'mcp'));
  const credential = () => fs.writeFileSync(path.join(root, 'mcp', 'client.token'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  if (installed) credential();
  /** What `agenthub mcp install` records: the clients it connected, and the bridge they start. */
  const manifestAt = (updatedAt, bridgeVersion, ...clients) => fs.writeFileSync(path.join(root, 'mcp', 'install.json'), JSON.stringify({ version: 1, bridgeVersion, entries: Object.fromEntries(clients.map((client) => [`${client}:user:-`, { client, scope: 'user', updatedAt }])) }));
  const manifest = (...args) => manifestAt(undefined, ...args);
  const db = new Db(path.join(root, 'state.db'));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const runs = new Map();
  const hub = { db, sessions: {}, runs: {}, alerts: [], extraRepos: [], msgSeq: 0, messageUpdates: new Map(), holds: new Map(), mailboxes: new Map(), flows: { runOf: (id) => runs.get(id) || null }, log() {}, emit() {}, save() {}, releaseHold() {}, resolveAlerts() {}, noteMessage() {}, deliver: async () => 'outbox-next-prompt' };
  hub.agents = new Agents(hub, { launch: { home: root } });
  hub.mcp = new Identity(hub, { home: root });
  let now = Date.now();
  const started = new Map(); // pid -> when the system says that process started
  hub.bootstrap = new AgentBootstrap(hub, { clock: () => now, processStart: (pid) => started.get(pid) ?? null });
  const session = (id = `claude:${crypto.randomUUID()}`, extra = {}) => (hub.sessions[id] = { id, agent: id.split(':')[0], sessionId: id.split(':')[1], cwd: root, status: 'idle', hookSeen: true, createdAt: now, startedAt: now, lastEventAt: now, outbox: [], messages: [], ...extra });
  /** One hook of a session, with what the hub does around it. → the context it answers with */
  const hook = (s, event, { pid = 4100, source } = {}) => {
    now += 1; s.lastEvent = event; s.pid = pid;
    if (event === 'UserPromptSubmit') s.turnStartedAt = now;
    hub.bootstrap.observe(s, { hook_event_name: event, source, hub_env: { [s.agent === 'claude' ? 'CLAUDE_PID' : 'PPID']: String(pid) } });
    s.status = { SessionEnd: 'ended', UserPromptSubmit: 'working' }[event] || (s.status === 'ended' ? 'idle' : s.status);
    return ['SessionStart', 'UserPromptSubmit'].includes(event) ? hub.bootstrap.context(s) : null;
  };
  const enroll = (args) => hub.bootstrap.enroll({ requestId: 'enroll', capabilities: CAPABILITIES, ...args });
  const caller = (proof) => hub.bootstrap.caller({ proof });
  const stored = () => JSON.stringify([hub.sessions, db.agents()]);
  return { root, db, hub, runs, session, hook, enroll, caller, stored, credential, manifest, manifestAt, started, advance: (ms) => { now += ms; } };
}

/** A coordinator with one connected worker, an open task and an unread message from that worker. */
async function team(f) {
  const s = f.session();
  const first = f.enroll({ ticket: ticketIn(f.hook(s, 'UserPromptSubmit')) }).receipt;
  const at = Date.now();
  const ws = f.session(`codex:${crypto.randomUUID()}`);
  const worker = { id: 'ag-worker', runtime: 'codex', role: 'worker', ownerId: 'owner', delegatedBy: first.agent.id, sessionId: ws.id, cwd: f.root, model: null, label: 'agenthub:worker:ag-worker', state: 'working', createdAt: at, attemptId: 'at-worker', history: [] };
  f.db.tx(() => {
    f.hub.agents.save(worker);
    f.db.insertAttempt({ id: worker.attemptId, agentId: worker.id, kind: 'launch', launchId: 'launch-worker', state: 'registered', reservedAt: at, startedAt: at, registeredAt: at });
    f.db.insertTask({ id: 'task-one', workerId: worker.id, coordinatorId: first.agent.id, requestId: 'spawn-one', prompt: 'fixture work', state: 'open', createdAt: at });
  });
  f.hub.agents.agents.set(worker.id, worker); ws.agentId = worker.id;
  const { token } = f.hub.mcp.issueAgent(worker, { id: worker.attemptId });
  const workerHandle = f.hub.mcp.connect({ token, requestId: 'worker', capabilities: CAPABILITIES }).receipt.handle;
  const sent = await f.hub.agents.send(f.hub.mcp.resolve(workerHandle), { to: first.agent.id, requestId: 'progress', text: 'Half way there.' });
  return { s, ws, worker, first, workerHandle, sent };
}

// ------------------------------------------------------------------ the proof
for (const runtime of ['claude', 'codex']) test(`${runtime}: every start and prompt of a plain chat brings a fresh proof that names it for many calls and enrolls nobody`, (t) => {
  const f = fixture(t); const s = f.session(`${runtime}:${crypto.randomUUID()}`);
  const seen = [];
  for (const [event, opts] of [['SessionStart', { source: 'startup' }], ['UserPromptSubmit'], ['SessionStart', { source: 'compact' }], ['UserPromptSubmit'], ['SessionStart', { source: 'resume' }]]) {
    const context = f.hook(s, event, opts);
    const proof = proofIn(context);
    assert.ok(proof, `${event} ${opts?.source || ''} carries a proof: ${context}`);
    assert.ok(ticketIn(context), 'the enrollment ticket is still offered beside it');
    assert.ok(context.split('\n').every((line) => line.startsWith('[agenthub] ')), 'one [agenthub] line per purpose');
    for (let i = 0; i < 3; i += 1) assert.deepEqual(f.caller(proof), { sessionId: s.id, via: 'proof' });
    assert.equal(f.stored().includes(proof), false, 'a proof is no property of a session or an agent');
    seen.push(proof);
  }
  assert.equal(new Set(seen).size, seen.length, 'each one is new');
  assert.equal(f.hub.agents.list().length, 0);
});

test('compaction keeps the proof a turn already has; a restart, another process and the session\'s end replace it', (t) => {
  const f = fixture(t); const s = f.session();
  const before = proofIn(f.hook(s, 'UserPromptSubmit'));
  const compacted = proofIn(f.hook(s, 'SessionStart', { source: 'compact' }));
  assert.equal(f.caller(before).sessionId, s.id, 'a call already on its way is not cut off by compaction');
  const resumed = proofIn(f.hook(s, 'SessionStart', { source: 'resume' }));
  for (const old of [before, compacted]) assert.throws(() => f.caller(old), { status: 409, code: 'proof_stale' });
  const elsewhere = proofIn(f.hook(s, 'UserPromptSubmit', { pid: 4200 }));
  assert.throws(() => f.caller(resumed), { code: 'proof_stale' }, 'the conversation goes on in another process');

  // What is left of the replaced process cannot cut off its successor.
  for (const event of ['PostToolUse', 'Stop']) f.hook(s, event, { pid: 4100 });
  assert.equal(f.caller(elsewhere).sessionId, s.id);
  f.hook(s, 'SessionEnd', { pid: 4100 }); s.status = 'working'; // the successor's next hook revives it
  assert.equal(f.caller(elsewhere).sessionId, s.id);

  f.hook(s, 'SessionEnd', { pid: 4200 });
  assert.throws(() => f.caller(elsewhere), { status: 410, code: 'session_ended' });
  f.hook(s, 'PostToolUse', { pid: 4200 }); assert.equal(s.status, 'idle', 'a late callback makes the session look alive again');
  assert.throws(() => f.caller(elsewhere), { code: 'proof_stale' }, 'its end closed the proofs from before');
  const reopened = proofIn(f.hook(s, 'UserPromptSubmit', { pid: 4200 }));
  assert.throws(() => f.caller(elsewhere), { code: 'proof_stale' }, 'the same process id does not revive an old proof');
  assert.equal(f.caller(reopened).sessionId, s.id);
  delete f.hub.sessions[s.id];
  assert.throws(() => f.caller(reopened), { code: 'proof_stale' }, 'a conversation the hub no longer knows');
});

test('a long turn keeps the proof it started with; a proof from an earlier turn expires after ten minutes', (t) => {
  const f = fixture(t); const s = f.session();
  const review = proofIn(f.hook(s, 'UserPromptSubmit'));
  f.advance(6 * BOOTSTRAP_TTL_MS);
  assert.equal(f.caller(review).sessionId, s.id, 'an hour into the same review');
  const next = proofIn(f.hook(s, 'UserPromptSubmit'));
  assert.throws(() => f.caller(review), { status: 409, code: 'proof_stale' });
  f.hook(s, 'UserPromptSubmit');
  assert.equal(f.caller(next).sessionId, s.id, 'a quick second prompt leaves the first one\'s calls alone');
  f.advance(BOOTSTRAP_TTL_MS + 1);
  assert.throws(() => f.caller(next), { code: 'proof_stale' });
});

test('forged, foreign and missing identities are refused, and a proof never speaks for another conversation', (t) => {
  const f = fixture(t); const a = f.session(); const b = f.session();
  const context = f.hook(a, 'UserPromptSubmit'); const proof = proofIn(context); const other = proofIn(f.hook(b, 'UserPromptSubmit'));
  const [body, signature] = proof.split('.'); const [otherBody] = other.split('.');
  const flipped = signature.slice(0, -1) + (signature.endsWith('A') ? 'B' : 'A');
  const later = body.slice(0, -1) + (body.endsWith('z') ? 'y' : 'z'); // the same generation, issued at another moment
  const signedAsTicket = `${body}.${f.hub.bootstrap.sign(body.slice('agenthub-proof:'.length))}`; // the key is shared, the purpose is signed too
  for (const bad of [`${body}.${flipped}`, `${later}.${signature}`, `${otherBody}.${signature}`, signedAsTicket, body, `${proof}.x`, ` ${proof}`, `${proof}\n`, ticketIn(context), ticketIn(context).replace('bootstrap', 'proof'), 'agenthub-proof:', 'x', '', 7, {}]) assert.throws(() => f.hub.bootstrap.verifyProof(bad), { status: 403, code: 'proof_invalid' }, JSON.stringify(bad));
  assert.throws(() => f.hub.bootstrap.caller({}), { status: 401, code: 'identity_required' });
  assert.throws(() => f.hub.bootstrap.enroll({ ticket: proof, requestId: 'x' }), { code: 'bootstrap_ticket' }, 'a proof is no ticket');

  const { handle } = f.enroll({ ticket: ticketIn(context) }).receipt;
  const principal = f.hub.mcp.resolve(handle);
  const coordinator = { sessionId: a.id, agentId: principal.agentId, role: 'coordinator' };
  assert.deepEqual(f.hub.bootstrap.caller({ principal }), { ...coordinator, via: 'handle' });
  assert.deepEqual(f.hub.bootstrap.caller({ principal, proof }), { ...coordinator, via: 'handle' });
  assert.deepEqual(f.caller(proof), { ...coordinator, via: 'proof' }, 'the proof stands for the same coordinator');
  assert.throws(() => f.hub.bootstrap.caller({ principal, proof: other }), { status: 403, code: 'proof_invalid' });
  f.hub.mcp.revokeAgent(f.hub.agents.agent(principal.agentId), 'fixture');
  assert.throws(() => f.hub.bootstrap.caller({ principal }), { code: 'handle_revoked' }, 'a handle revoked since the request was authenticated');
});

test('sessions the hub started for a job get no proof with their prompts, helpers get none at all', (t) => {
  const f = fixture(t);
  const flow = f.session(); f.runs.set(flow.id, { id: 'run1' });
  let context = f.hook(flow, 'UserPromptSubmit');
  assert.ok(proofIn(context), 'a chat bound to a flow by hand can still answer another conversation'); assert.equal(ticketIn(context), undefined);
  flow.launch = { runId: 'run1' };
  assert.equal(f.hook(flow, 'UserPromptSubmit'), null, 'a launched role works on its instructions only');
  assert.ok(proofIn(f.hub.bootstrap.replyCapability(flow)));
  f.runs.clear();
  assert.ok(proofIn(f.hook(flow, 'UserPromptSubmit')), 'after its run it is a conversation like any other');
  for (const mark of ['helper', 'appHelper']) {
    const s = f.session(undefined, { [mark]: true });
    assert.equal(f.hook(s, 'UserPromptSubmit'), null); assert.equal(f.hub.bootstrap.replyCapability(s), null);
  }
  const plain = f.session(); fs.rmSync(path.join(f.root, 'mcp', 'client.token'));
  assert.equal(f.hook(plain, 'UserPromptSubmit'), null, 'without the MCP connection there is nothing to prove it to');
  assert.equal(f.hub.bootstrap.replyCapability(plain), null);
});

// ------------------------------------------------------------------ answering
test('an idle recipient is handed a proof with the message, also one the hub saw before proofs existed', (t) => {
  const f = fixture(t); const s = f.session(undefined, { pid: 4100 });
  const line = f.hub.bootstrap.replyCapability(s);
  assert.match(line, /^\[agenthub\] [^\n]*agenthub_session_send[^\n]*$/);
  assert.ok(line.endsWith(` If you have no agenthub_session_send tool, tell the user to ${RECONNECT.claude}.`), `a recipient that may lack the tool is told what to say: ${line}`);
  assert.equal(f.caller(proofIn(line)).sessionId, s.id);
  assert.doesNotMatch(f.hub.bootstrap.replyCapability(s), /tell the user/, 'not once it used the tools');
  const prompt = proofIn(f.hook(s, 'UserPromptSubmit'));
  assert.equal(f.caller(proofIn(line)).sessionId, s.id, 'its next prompt in the same process keeps that proof');
  f.hook(s, 'SessionEnd');
  assert.equal(f.hub.bootstrap.replyCapability(s), null, 'nothing is handed to a conversation that ended');
  assert.throws(() => f.caller(prompt), { code: 'session_ended' });
});

test('the reply channel is ready once proven, and otherwise says what has to reconnect', (t) => {
  const f = fixture(t, { installed: false }); const s = f.session(); const x = f.session(`codex:${crypto.randomUUID()}`);
  const { manifest } = f;
  const channel = (of) => { const { state, note } = f.hub.bootstrap.replyChannel(of); assert.equal(note === null, state === 'ready', `${state}: ${note}`); return [state, note]; };
  assert.match(channel(s).join(), /^unavailable,.*agenthub mcp install --client claude-code.*restart/);
  assert.match(channel(x).join(), /^unavailable,.*--client codex/);

  f.credential();
  assert.equal(channel(s)[0], 'unverified', 'a connection set up by hand leaves no manifest');
  manifest(BRIDGE_VERSION, 'codex');
  assert.match(channel(s).join(), /^unavailable,.*Claude has no AgentHub MCP connection/, 'installed for the other client only');
  assert.equal(channel(x)[0], 'unverified');
  for (const old of ['0.13.0', '0.9.2']) {
    manifest(old, 'codex', 'claude-code');
    assert.match(channel(s).join(), /^unavailable,.*mcp install --client claude-code", then open \/mcp in that conversation /, `bridge ${old} has no collaboration tools: a new connection alone would not help`);
    assert.match(channel(x).join(), /^unavailable,.*mcp install --client codex", then restart the app that conversation runs in/);
    assert.match(f.hub.bootstrap.replyCapability(s), /tell the user to run "agenthub mcp install --client claude-code", then open \/mcp in this conversation /);
  }
  for (const known of [BRIDGE_VERSION, '1.0.0', undefined]) { manifest(known, 'codex', 'claude-code'); assert.equal(channel(s)[0], 'unverified', String(known)); }

  f.caller(proofIn(f.hook(s, 'UserPromptSubmit')));
  assert.equal(channel(s)[0], 'ready'); assert.equal(channel(x)[0], 'unverified', 'one conversation proves nothing about another');
  f.hook(s, 'SessionEnd'); f.hook(s, 'SessionStart', { source: 'resume' });
  assert.equal(channel(s)[0], 'ready', 'closing and reopening the chat keeps it');
  f.credential();
  assert.match(channel(s).join(), /^unverified,.*reinstalled.*: open \/mcp in that conversation /, 'a running bridge still has the old credential');
});

for (const [runtime, client] of [['claude', 'claude-code'], ['codex', 'codex']]) test(`${runtime}: an older installed bridge is offered what it can use, and how to update instead of a proof`, (t) => {
  const f = fixture(t); const s = f.session(`${runtime}:${crypto.randomUUID()}`);
  const update = new RegExp(`too old .*tell the user to run "agenthub mcp install --client ${client}", then ${RECONNECT[runtime]}\\.$`);
  const unusable = /agenthub-proof:|with proof|agenthub_session_|agenthub_agent_(receive|status|acknowledge)/; // its 25 tools take no proof
  const guided = (text, what) => { assert.match(text, update, what); assert.doesNotMatch(text, unusable, what); return text; };
  f.manifest('0.13.0', 'codex', 'claude-code');

  assert.ok(ticketIn(guided(f.hook(s, 'SessionStart', { source: 'startup' }), 'a start')), 'the way to delegate stays: that bridge takes a ticket');
  const ticket = ticketIn(guided(f.hook(s, 'UserPromptSubmit'), 'a prompt'));
  const { agent, handle } = f.enroll({ ticket, capabilities: ['instruction_read'] }).receipt;
  for (const [event, opts] of [['UserPromptSubmit'], ['SessionStart', { source: 'compact' }]]) assert.ok(guided(f.hook(s, event, opts), `a coordinator's ${event}`).includes(`coordinator ${agent.id}`));
  assert.equal(f.hub.mcp.resolve(handle).agentId, agent.id, 'a handle the conversation still knows works as before');
  assert.match(f.hub.bootstrap.replyCapability(s), new RegExp(`If you have no agenthub_session_send tool, tell the user to run "agenthub mcp install --client ${client}"`), 'a message that waits for an answer says it too');
  f.hub.links = { counts: () => ({ open: 2 }) };
  assert.match(guided(f.hook(s, 'SessionStart', { source: 'compact' })), /2 open collaborations: tell the user/);
  assert.match(guided(f.hook(s, 'UserPromptSubmit')), /Only if you need that, tell the user/, 'its prompts do not press for it');

  // Installed again: the proof is back at once. Until it connects again it still runs the old bridge, so it hears that too.
  f.manifest(BRIDGE_VERSION, 'codex', 'claude-code'); f.hub.links = null;
  assert.doesNotMatch(f.hook(s, 'UserPromptSubmit'), /tell the user/);
  const context = f.hook(s, 'SessionStart', { source: 'compact' });
  assert.ok(context.endsWith(` If agenthub_agent_enroll takes no proof or there is no agenthub_session_find, tell the user to ${RECONNECT[runtime]}.`), context); assert.doesNotMatch(context, /too old|mcp install/);
  assert.equal(f.enroll({ proof: proofIn(context), requestId: 'again' }).receipt.agent.id, agent.id, 'the same coordinator');
  assert.doesNotMatch(f.hook(s, 'SessionStart', { source: 'compact' }), /tell the user/, 'not once the new tools were used');
});

test('only a bridge known to be older withholds the proof', (t) => {
  const f = fixture(t); const offered = (what, s = f.session()) => { const context = f.hook(s, 'UserPromptSubmit'); assert.ok(proofIn(context) && ticketIn(context), what); assert.doesNotMatch(context, /too old|tell the user/, what); return { s, proof: proofIn(context) }; };
  offered('connected by hand: no manifest');
  for (const version of [undefined, BRIDGE_VERSION, '1.0.0']) { f.manifest(version, 'claude-code'); offered(`installed bridge ${version}`); }
  f.manifest('0.13.0', 'codex'); offered('an old bridge for the other app only: this one may be connected by hand');
  const { s, proof } = offered('about to use it'); f.caller(proof);
  f.manifest('0.13.0', 'claude-code'); offered('it has used the collaboration tools', s);
});

for (const runtime of ['claude', 'codex']) test(`${runtime}: an open conversation whose process is older than the installed tools hears with every prompt how to get them, and only until it uses them`, (t) => {
  const f = fixture(t); const at = Date.now(); f.manifestAt(at, BRIDGE_VERSION, 'codex', 'claude-code');
  const [older, newer, undated] = [10, 20, 30]; f.started.set(older, at - 60_000); f.started.set(newer, at + 60_000);
  const chat = () => f.session(`${runtime}:${crypto.randomUUID()}`);
  const told = (s, pid, event = 'UserPromptSubmit', source) => { const line = f.hook(s, event, { pid, source }); assert.ok(proofIn(line)); return / If you have no agenthub_session_find tool, tell the user to (.*)\.$/.exec(line)?.[1] ?? null; };

  const s = chat();
  assert.deepEqual([told(s, older), told(s, older), told(s, older, 'SessionStart', 'compact')], Array(3).fill(RECONNECT[runtime]));
  f.caller(proofIn(f.hook(s, 'UserPromptSubmit', { pid: older }))); // connected again, and used
  assert.deepEqual([told(s, older), told(s, older, 'SessionStart', 'compact')], [null, null]);

  const fresh = chat();
  assert.deepEqual([told(fresh, newer, 'SessionStart', 'startup'), told(fresh, newer)], [null, null], 'started with the tools: its prompts stay short');
  assert.equal(told(chat(), undated), RECONNECT[runtime], 'a process nobody can date may be an old one');

  // Its next process counts, also when the start hook was lost; and a later install makes that one old in turn.
  const reopened = chat(); assert.equal(told(reopened, older), RECONNECT[runtime]); assert.equal(told(reopened, newer), null);
  f.manifestAt(at + 120_000, BRIDGE_VERSION, runtime === 'claude' ? 'claude-code' : 'codex'); assert.equal(told(reopened, newer), RECONNECT[runtime]);
  f.manifestAt(at + 120_000, BRIDGE_VERSION, runtime === 'claude' ? 'codex' : 'claude-code'); assert.equal(told(reopened, newer), null, 'installed for the other app only: this one may be connected by hand');
});

test('a coordinator whose process is older than the installed tools hears it with its prompts as well', (t) => {
  const f = fixture(t); const s = f.session(); f.started.set(4100, Date.now() - 60_000);
  f.enroll({ ticket: ticketIn(f.hook(s, 'UserPromptSubmit')), capabilities: ['instruction_read'] }); // through the bridge from before
  f.manifestAt(Date.now(), BRIDGE_VERSION, 'claude-code');
  assert.ok(f.hook(s, 'UserPromptSubmit').endsWith(` If agenthub_agent_enroll takes no proof or there is no agenthub_session_find, tell the user to ${RECONNECT.claude}.`));
});

test('a handle proves the reply channel only when its bridge has the collaboration tools', (t) => {
  const f = fixture(t); const old = f.session(); const current = f.session();
  f.enroll({ ticket: ticketIn(f.hook(old, 'UserPromptSubmit')), capabilities: ['instruction_read'] });
  assert.equal(f.hub.bootstrap.replyChannel(old).state, 'unverified', 'an older bridge runs until its app restarts');
  const { receipt } = f.enroll({ ticket: ticketIn(f.hook(current, 'UserPromptSubmit')), capabilities: [...CAPABILITIES, 'made_up'] });
  assert.deepEqual(receipt.clientCapabilities, CAPABILITIES);
  assert.equal(f.hub.bootstrap.replyChannel(current).state, 'ready');
});

test('a start tells a conversation which collaborations are still open; its prompts do not repeat it', (t) => {
  const f = fixture(t); const s = f.session();
  f.hub.links = { counts: (id) => ({ open: id === s.id ? 2 : 0, pending: 1, total: 3 }) };
  assert.match(f.hook(s, 'SessionStart', { source: 'compact' }), /2 open collaborations: agenthub_agent_status .*agenthub_agent_receive/);
  assert.doesNotMatch(f.hook(s, 'UserPromptSubmit'), /open collaboration/);
  assert.doesNotMatch(f.hook(f.session(), 'SessionStart', { source: 'startup' }), /open collaboration/);
});

// ------------------------------------------------------------------ the coordinator that lost its handle
test('a compacted coordinator gets a new handle for the same agent: worker, task and unread message are all there', async (t) => {
  const f = fixture(t); const { s, worker, first, workerHandle, sent } = await team(f);
  const before = f.hub.agents.agent(first.agent.id); const attempts = f.db.attemptsOf(before.id).length;
  const context = f.hook(s, 'SessionStart', { source: 'compact' });
  assert.match(context, new RegExp(`coordinator ${before.id}.*agenthub_agent_enroll with proof`)); assert.equal(ticketIn(context), undefined, 'a connected coordinator is offered no second enrollment');
  const { receipt, replayed } = f.enroll({ proof: proofIn(context), requestId: 'reconnect' });

  assert.deepEqual([receipt.agent.id, receipt.sessionId, receipt.reconnected, replayed], [before.id, s.id, true, false]);
  assert.deepEqual(receipt.tasks.map((x) => [x.id, x.workerId, x.state]), [['task-one', worker.id, 'open']], 'it is told about the worker it no longer remembers');
  assert.equal(receipt.task.id, 'task-one');
  const who = f.hub.mcp.resolve(receipt.handle);
  assert.deepEqual(f.hub.agents.receive(who).items.map((x) => x.id), [sent.deliveryId], 'the message it had not acknowledged');
  assert.throws(() => f.hub.mcp.resolve(first.handle), { code: 'handle_revoked' }, 'the lost handle is no good to whoever finds it');
  assert.equal(f.hub.mcp.resolve(workerHandle).agentId, worker.id, 'the worker\'s own connection is untouched');
  assert.equal(f.hub.agents.agent(before.id), before, 'the live record is the same object, for work that is under way');
  assert.deepEqual([before.attemptId, f.db.attemptsOf(before.id).length, f.hub.agents.list().length], [first.agent && who.attemptId, attempts, 2], 'no new agent and no new attempt');
  assert.equal(f.db.sessionHandles(s.id).length, 1);
  assert.deepEqual(before.history.map((h) => h.event).slice(-2), ['reconnected', 'connected']);
  assert.equal(f.stored().includes(receipt.handle), false);
});

test('a repeated reconnect answers with the handle that works now and the tasks as they are now', async (t) => {
  const f = fixture(t); const { s, first } = await team(f);
  const proof = proofIn(f.hook(s, 'SessionStart', { source: 'compact' }));
  const again = f.enroll({ proof, requestId: 'enroll' });
  assert.deepEqual([again.replayed, again.receipt.handle], [true, first.handle], 'the request id it enrolled with gives back the handle it had');
  assert.deepEqual(first.tasks, []); assert.deepEqual(again.receipt.tasks.map((x) => x.id), ['task-one']); assert.equal(again.receipt.task.id, 'task-one');
  const one = f.enroll({ proof, requestId: 'lost-answer' }); const two = f.enroll({ proof, requestId: 'lost-answer' });
  assert.deepEqual([one.replayed, two.replayed, two.receipt.handle], [false, true, one.receipt.handle]);
  const three = f.enroll({ proof, requestId: 'another' });
  assert.notEqual(three.receipt.handle, one.receipt.handle);
  assert.notEqual(f.enroll({ proof, requestId: 'lost-answer' }).receipt.handle, one.receipt.handle, 'a replaced handle is never handed out again');
});

test('a failed reconnect changes nothing: the old handle keeps working and the next try succeeds', async (t) => {
  const f = fixture(t); const { s, first } = await team(f);
  const proof = proofIn(f.hook(s, 'SessionStart', { source: 'compact' }));
  const agent = f.hub.agents.agent(first.agent.id); const before = JSON.stringify([agent, f.db.agents()]);
  const insert = f.db.insertHandle; f.db.insertHandle = () => { throw new Error('fixture: disk full'); };
  assert.throws(() => f.enroll({ proof, requestId: 'reconnect' }), /disk full/);
  f.db.insertHandle = insert;
  assert.equal(f.hub.mcp.resolve(first.handle).agentId, agent.id);
  assert.equal(JSON.stringify([agent, f.db.agents()]), before);
  assert.equal(f.enroll({ proof, requestId: 'reconnect' }).receipt.agent.id, agent.id);
});

test('only the coordinator\'s own current session reconnects: not an earlier process, attempt or enrollment, a worker or a plain chat', async (t) => {
  const f = fixture(t); const { s, ws, first, workerHandle } = await team(f);
  const refused = (proof, code) => { assert.throws(() => f.enroll({ proof, requestId: crypto.randomUUID() }), { code }); assert.equal(f.db.sessionHandles(s.id).length, 1); };
  refused(proofIn(f.hook(f.session(), 'UserPromptSubmit')), 'not_coordinator');
  assert.equal(f.hook(ws, 'UserPromptSubmit'), null, 'a worker\'s prompts carry no proof');
  const asWorker = proofIn(f.hub.bootstrap.replyCapability(ws));
  assert.deepEqual(f.caller(asWorker), { sessionId: ws.id, via: 'proof', agentId: 'ag-worker', role: 'worker' });
  refused(asWorker, 'not_coordinator'); assert.ok(f.hub.mcp.resolve(workerHandle));

  const old = proofIn(f.hook(s, 'UserPromptSubmit'));
  f.hook(s, 'SessionStart', { source: 'resume', pid: 4300 });
  refused(old, 'proof_stale');

  // The hub continued the coordinator in a new attempt. A proof from before that attempt registered cannot take it over.
  const proof = proofIn(f.hook(s, 'UserPromptSubmit', { pid: 4300 })); const agent = f.hub.agents.agent(first.agent.id);
  f.advance(10); const at = f.hub.bootstrap.clock();
  f.db.tx(() => { f.db.insertAttempt({ id: 'at-next', agentId: agent.id, kind: 'resume', launchId: 'launch-next', state: 'registered', reservedAt: at, startedAt: at, registeredAt: at }); agent.attemptId = 'at-next'; f.hub.agents.save(agent); });
  refused(proof, 'proof_stale'); assert.equal(f.caller(proof).sessionId, s.id, 'it still names the conversation');
  assert.equal(f.enroll({ proof: proofIn(f.hook(s, 'UserPromptSubmit', { pid: 4300 })), requestId: 'after' }).receipt.agent.id, agent.id);

  // The owner reissued the enrollment: the new one counts, not a proof from before.
  const earlier = proofIn(f.hook(s, 'UserPromptSubmit', { pid: 4300 }));
  f.advance(10); await f.hub.agents.enroll({ sessionId: s.id });
  assert.throws(() => f.enroll({ proof: earlier, requestId: 'x' }), { code: 'proof_stale' });
  assert.equal(f.db.sessionHandles(s.id).length, 0, 'the owner\'s new token stays unused and valid');
});

test('stopping the coordinator role ends the enrollment, not the conversation', async (t) => {
  const f = fixture(t); const s = f.session();
  const context = f.hook(s, 'UserPromptSubmit'); const { agent } = f.enroll({ ticket: ticketIn(context) }).receipt;
  f.db.updateAttempt(f.hub.agents.agent(agent.id).attemptId, { pid: null }); // no real process belongs to this fixture
  await f.hub.agents.stop(agent.id, 'fixture owner stop');
  assert.deepEqual(f.caller(proofIn(context)), { sessionId: s.id, via: 'proof' }, 'it can finish what another conversation asked of it');
  assert.throws(() => f.enroll({ proof: proofIn(context) }), { code: 'not_coordinator' });
  assert.ok(ticketIn(f.hook(s, 'UserPromptSubmit')), 'its next prompt offers a new enrollment');
});

test('a ticket and a proof together do what applies: enroll a plain chat, reconnect a coordinator', (t) => {
  const f = fixture(t); const s = f.session(); const context = f.hook(s, 'UserPromptSubmit');
  const both = { ticket: ticketIn(context), proof: proofIn(context) };
  const first = f.enroll(both); assert.equal(first.receipt.reconnected, undefined); assert.equal(f.hub.agents.list().length, 1);
  assert.throws(() => f.enroll({ ticket: ticketIn(context), requestId: 'other' }), { code: 'already_used' });
  const again = f.enroll({ ...both, proof: proofIn(f.hook(s, 'SessionStart', { source: 'compact' })), requestId: 'after-compaction' });
  assert.deepEqual([again.receipt.reconnected, again.receipt.agent.id, f.hub.agents.list().length], [true, first.receipt.agent.id, 1]);
});

// ------------------------------------------------------------------ records
test('redaction cuts handles, tickets and proofs out of recorded text and keeps enrollment tokens', (t) => {
  const f = fixture(t); const context = f.hook(f.session(), 'UserPromptSubmit');
  const { handle } = f.enroll({ ticket: ticketIn(context) }).receipt;
  const call = JSON.stringify({ proof: proofIn(context), handle, text: `see ${context}` });
  const kept = redactSecrets(call);
  for (const secret of [proofIn(context), ticketIn(context), handle]) assert.equal(kept.includes(secret.slice(-20)), false);
  assert.deepEqual(JSON.parse(kept).proof, 'agenthub-proof:…'); assert.match(kept, /agenthub-session:….*agenthub-bootstrap:…/);
  const token = 'call agenthub_session_connect with token "agenthub-enroll:e1.0123456789abcdef0123456789abcdef"';
  assert.equal(redactSecrets(token), token); assert.equal(redactSecrets('pass agenthub-proof: as proof'), 'pass agenthub-proof: as proof');
});
