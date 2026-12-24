// Desktop-aware recovery. Where a conversation lives is kept apart from where it was seen last; a conversation
// that lives in a desktop app is reopened there and never continued through a CLI; what was queued for it while it
// was away reaches the same session id exactly once. Real hub with synthetic hooks, and the agent service against a
// fixture database: no provider, no model and no live hub.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Db } from '../../server/core/db.mjs';
import { Agents, canonical, renderDelivery } from '../../server/core/delegation.mjs';
import { describe, interfaceOf, cliResumable, desktopEvidence, recoveryOf } from '../../server/core/reach.mjs';
import { DatabaseSync } from 'node:sqlite';
import { startHub } from '../helpers.mjs';

const desktop = (host, more = {}) => ({ hub_env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_HOST_SESSION_ID: host, ...more } });
const cli = (more = {}) => ({ hub_env: { CLAUDE_CODE_ENTRYPOINT: 'cli', ...more } });

let H, root, launched;
before(async () => {
  // Any CLI the hub starts leaves a line here: the tests below assert that none is ever started.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-desktop-recovery-'));
  launched = path.join(root, 'launched.log');
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  for (const name of ['claude', 'codex', 'gh']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${launched}"\nexit 1\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'named-sessions desktop-recovery', root, paths: ['bin/', 'launched.log', 'hub/'], processes: ['one disposable hub, stopped in after()'], liveHubUsed: false, cleanup: 'Stop the test hub and remove this directory.' }, null, 2));
  H = await startHub({ home: path.join(root, 'hub'), env: { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`, AGENTHUB_HOLD_SECONDS: '2' } });
});
after(async () => { await H.stop(); fs.rmSync(root, { recursive: true, force: true }); });

const session = async (id) => (await H.api(`/api/sessions/${id}`)).body;
const cliCalls = () => (fs.existsSync(launched) ? fs.readFileSync(launched, 'utf8').split('\n').filter((l) => /^(claude|codex) /.test(l) && !/^codex queue\b/.test(l)) : []);

test('every session says where it lives, what it does, how a message gets in and whether its id is confirmed', async () => {
  await H.hook('claude', 'facts-desktop', 'SessionStart', { source: 'startup', ...desktop('local_facts') });
  await H.hook('claude', 'facts-cli', 'SessionStart', { source: 'startup', ...cli() });
  await H.hook('claude', 'facts-unseen', 'SessionStart', { source: 'startup' });
  const state = (await H.api('/api/state')).body;
  const of = (id) => state.sessions.find((s) => s.id === `claude:${id}`);

  const d = of('facts-desktop');
  assert.deepEqual(d.app, { id: 'claude-desktop', kind: 'desktop', label: 'Claude Desktop', lastSeen: null });
  assert.equal(d.activity, 'idle');
  assert.equal(d.reach.key, 'turn', 'open, but nothing listens for deliveries');
  assert.equal(d.reach.command, null, 'no terminal command for a desktop conversation');
  assert.match(d.reach.next, /in Claude Desktop/);
  assert.deepEqual(d.identity, { state: 'confirmed', note: null });
  assert.deepEqual(d.collab, { open: 0, pending: 0, total: 0 });

  const c = of('facts-cli');
  assert.equal(c.app.kind, 'terminal');
  assert.equal(c.reach.command, 'claude --resume facts-cli', 'a terminal conversation carries its command while it is live too');

  const u = of('facts-unseen');
  assert.equal(u.app.kind, 'unknown', 'an app the hub never saw is not guessed from the provider');
  assert.equal(u.reach.command, 'claude --resume facts-unseen');

  await H.hook('claude', 'facts-desktop', 'UserPromptSubmit', { prompt: 'work', ...desktop('local_facts') });
  assert.equal((await session('claude:facts-desktop')).reach.key, 'busy');
  await H.hook('claude', 'facts-desktop', 'SessionEnd', { reason: 'other' });
  const ended = await session('claude:facts-desktop');
  assert.equal(ended.activity, 'ended');
  assert.equal(ended.reach.key, 'reopen');
  assert.equal(ended.reach.label, 'Reopen in Claude Desktop');
  assert.match(ended.reach.next, /Open "[^"]+" \(facts-de\) in the Claude Desktop sidebar\./);
  assert.match(ended.reach.next, /opening alone may not wake it/);
  assert.equal(ended.reach.command, null);
  assert.equal(ended.reach.open, null, 'no address is offered that was not verified to reopen this exact conversation');
  const endedCli = (await H.hook('claude', 'facts-cli', 'SessionEnd', { reason: 'other' }), await session('claude:facts-cli'));
  assert.equal(endedCli.reach.key, 'reopen');
  assert.equal(endedCli.reach.command, 'claude --resume facts-cli');
});

test('a later CLI attempt does not erase a Desktop home, and an inherited host id or entrypoint does not forge one', async () => {
  await H.hook('claude', 'home-d', 'SessionStart', { source: 'startup', ...desktop('local_home') });
  // The same conversation, continued once through a terminal.
  await H.hook('claude', 'home-d', 'SessionStart', { source: 'resume', ...cli({ CLAUDE_CODE_HOST_SESSION_ID: 'local_home' }) });
  const d = await session('claude:home-d');
  assert.equal(d.app.kind, 'desktop');
  assert.deepEqual(d.app.lastSeen, { id: 'terminal', kind: 'terminal', label: 'terminal' });
  assert.equal(d.entrypoint, 'cli', 'the interface seen last is recorded as it was');
  assert.equal(d.desktop.entrypoint, 'claude-desktop');
  assert.equal(d.reach.command, null);

  // A CLI started from inside that Desktop conversation inherits its host id: it is a terminal conversation of its own.
  await H.hook('claude', 'home-child', 'SessionStart', { source: 'startup', ...cli({ CLAUDE_CODE_HOST_SESSION_ID: 'local_home' }) });
  const child = await session('claude:home-child');
  assert.equal(child.app.kind, 'terminal');
  assert.equal(child.desktop, undefined);
  assert.equal(child.reach.command, 'claude --resume home-child');
  assert.equal((await session('claude:home-d')).identity.state, 'confirmed', 'a CLI that only inherited the host id claims nothing');

  // A process this hub's own launch started is a terminal conversation whatever environment it inherited.
  await H.hook('claude', 'home-worker', 'SessionStart', { source: 'startup', ...desktop('local_home', { AGENTHUB_LAUNCH_ID: 'lead-inherited-env' }) });
  const worker = await session('claude:home-worker');
  assert.equal(worker.app.kind, 'terminal');
  assert.equal(worker.desktop, undefined);
  assert.equal((await session('claude:home-d')).identity.state, 'confirmed');
});

test('another session id under the same Desktop window pauses the first until it reports again', async () => {
  await H.hook('claude', 'ident-one', 'SessionStart', { source: 'startup', ...desktop('local_ident') });
  await H.hook('claude', 'ident-one', 'SessionEnd', { reason: 'clear' });
  await H.hook('claude', 'ident-two', 'SessionStart', { source: 'clear', ...desktop('local_ident') });
  let one = await session('claude:ident-one');
  assert.equal(one.identity.state, 'uncertain');
  assert.match(one.identity.note, /under another session id.*\(ident-tw\)/);
  assert.equal(one.reach.key, 'reopen', 'an ended session always says how it comes back');
  assert.equal(one.reach.label, 'Waiting for the original session');
  assert.match(one.reach.next, /wait until this id reports again/);
  assert.equal((await session('claude:ident-two')).identity.state, 'confirmed');

  // Fresh evidence from the original id settles it; a name or a folder never does.
  await H.api('/api/sessions/claude:ident-two/name', { name: 'ident-one' });
  assert.equal((await session('claude:ident-one')).identity.state, 'uncertain');
  await H.hook('claude', 'ident-one', 'SessionStart', { source: 'resume', ...desktop('local_ident') });
  one = await session('claude:ident-one');
  assert.deepEqual(one.identity, { state: 'confirmed', note: null });
  assert.equal((await session('claude:ident-two')).identity.state, 'uncertain');
});

test('an ended Desktop conversation keeps its queued instruction, is not continued through a CLI, and gets it once under the same id', async () => {
  const D = 'reopen-d', P = 'reopen-p';
  await H.hook('claude', D, 'SessionStart', { source: 'startup', ...desktop('local_reopen') });
  await H.hook('claude', D, 'SessionEnd', { reason: 'other' });
  await H.hook('claude', P, 'SessionStart', { source: 'startup', ...cli() });
  const res = await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: `claude:${D}`, b: `claude:${P}` }, params: { task: 'Desktop-bound task' }, hold: false });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const run = res.body;

  let d = await session(`claude:${D}`);
  assert.equal(d.status, 'ended');
  assert.equal(d.outbox.length, 1);
  assert.equal(d.outbox[0].transport, 'outbox-next-prompt');
  assert.equal(d.reach.key, 'reopen');
  assert.match(d.reach.next, new RegExp(`Flow run ${run.id} waits for it as a\\.`));
  const alert = (await H.api('/api/state')).body.alerts.find((a) => a.sessionId === `claude:${D}` && a.runId === run.id && /is inactive/.test(a.title));
  assert.ok(alert, 'the run says that it waits');
  assert.match(alert.detail, /in the Claude Desktop sidebar\. It receives the queued message there, under the same session ID\./);
  assert.doesNotMatch(alert.detail, /claude --resume|in a terminal|Resume this session/, 'no terminal fallback is offered for a desktop conversation');

  // A new chat or a fork in the same app is another conversation: it gets nothing.
  const other = await H.hook('claude', `${D}-fork`, 'SessionStart', { source: 'startup', ...desktop('local_reopen_fork') });
  assert.doesNotMatch(JSON.stringify(other.body), /Desktop-bound task/);
  assert.equal((await session(`claude:${D}`)).outbox.length, 1);

  // Reopened under the same id: the instruction goes with that hook, once.
  const first = await H.hook('claude', D, 'SessionStart', { source: 'resume', ...desktop('local_reopen') });
  assert.match(first.body.hookSpecificOutput.additionalContext, /Desktop-bound task/);
  d = await session(`claude:${D}`);
  assert.equal(d.outbox.length, 0);
  assert.equal(d.messages.filter((m) => /Desktop-bound task/.test(m.text) && m.deliveredAt).length, 1);
  const again = await H.hook('claude', D, 'UserPromptSubmit', { prompt: 'continue', ...desktop('local_reopen') });
  assert.doesNotMatch(JSON.stringify(again.body), /Desktop-bound task/, 'not handed over a second time');

  assert.deepEqual(cliCalls(), [], 'the hub started no CLI');
  assert.doesNotMatch(H.log(), /resumed (a|b) \(|resuming claude:/);
  await H.api(`/api/runs/${run.id}/stop`, {});
});

test('a Codex thread is a desktop conversation by its own recorded origin, and a terminal one keeps its command', async () => {
  const rollout = (name, originator) => {
    const file = path.join(root, `${name}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: name, originator, cli_version: '0.0.0-test', cwd: root } })}\n`);
    return file;
  };
  await H.hook('codex', 'cx-desktop', 'SessionStart', { source: 'startup', transcript_path: rollout('cx-desktop', 'Codex Desktop') });
  await H.hook('codex', 'cx-exec', 'SessionStart', { source: 'startup', transcript_path: rollout('cx-exec', 'codex_exec') });
  const d = await session('codex:cx-desktop');
  assert.equal(d.originator, 'Codex Desktop');
  assert.equal(d.app.kind, 'desktop');
  assert.equal(d.app.label, 'ChatGPT app');
  assert.equal(d.reach.command, null);
  const e = await session('codex:cx-exec');
  assert.equal(e.app.kind, 'terminal');
  assert.equal(e.reach.command, 'codex resume cx-exec');
});

// ---------------------------------------------------------------------------------------------- pure rules
test('reach rules: evidence, precedence and the keys', () => {
  assert.equal(desktopEvidence('claude', { entrypoint: 'cli', hostSessionId: 'local_x' }), null, 'a host id alone proves nothing');
  assert.deepEqual(desktopEvidence('claude', { entrypoint: 'claude-desktop', hostSessionId: 'local_x' }), { entrypoint: 'claude-desktop', hostSessionId: 'local_x' });
  const base = { id: 'claude:abcdef012345', agent: 'claude', sessionId: 'abcdef012345', status: 'idle', name: 'Reviewer' };
  // What the conversation showed first wins over what a hub launch asked for and over what was seen last.
  assert.equal(interfaceOf({ ...base, desktop: { entrypoint: 'claude-desktop' }, entrypoint: 'cli', launch: { provider: 'claude-cli' } }).kind, 'desktop');
  assert.equal(interfaceOf({ ...base, hubStarted: true, entrypoint: 'claude-desktop' }).kind, 'terminal');
  assert.equal(interfaceOf({ ...base, launch: { provider: 'claude-cli' }, entrypoint: 'claude-desktop' }).kind, 'terminal');
  assert.equal(interfaceOf({ ...base, launch: { provider: 'claude-desktop' } }).kind, 'desktop', 'an assisted launch names the app when no hook did');
  assert.equal(interfaceOf({ ...base, agent: 'codex', launch: { provider: 'codex-app' } }).label, 'ChatGPT app');
  assert.equal(interfaceOf({ ...base, entrypoint: 'claude-vscode' }).kind, 'ide');
  assert.equal(cliResumable({ ...base, desktop: { entrypoint: 'claude-desktop' } }), false);
  assert.equal(cliResumable({ ...base, entrypoint: 'claude-vscode' }), false);
  assert.equal(cliResumable({ ...base, entrypoint: 'cli' }), true);
  assert.equal(cliResumable(base), true, 'an unseen app keeps today\'s behaviour');
  assert.equal(recoveryOf({ ...base, openUrl: 'claude://code/new?folder=/x' }).open, null, 'a link that starts a new chat is never an Open address');

  const key = (s, live) => describe(s, live).reach.key;
  assert.equal(key({ ...base, status: 'ended', muted: true }, { run: { id: 'r1', role: 'a' } }), 'reopen', 'ended wins over muted and flow');
  assert.match(describe({ ...base, status: 'ended', muted: true }, { run: { id: 'r1', role: 'a' } }).reach.next, /Flow run r1 waits for it as a\. Unmute it/);
  assert.equal(key({ ...base, muted: true }, { held: true }), 'muted');
  assert.equal(key(base, { run: { id: 'r1', role: 'a' }, held: true }), 'flow');
  assert.equal(key(base, { identity: { state: 'uncertain', note: 'n' }, held: true }), 'uncertain');
  assert.equal(key(base, { held: true }), 'now');
  assert.equal(key(base, { mailbox: true }), 'now');
  assert.equal(key({ ...base, status: 'working' }, { mailbox: true }), 'busy');
  assert.equal(key({ ...base, attention: { type: 'permission_prompt' } }, {}), 'busy');
  assert.equal(key({ ...base, agent: 'codex' }, {}), 'queue');
  assert.equal(key(base, {}), 'turn');
});

// ---------------------------------------------------------------------------------------------- agents
function agentFixture(t, { session = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-desktop-agent-'));
  fs.writeFileSync(path.join(dir, 'inventory.json'), JSON.stringify({ task: 'named-sessions desktop-recovery (agents)', root: dir, paths: ['hub/state.db'], processes: [], liveHubUsed: false, cleanup: 'Close the fixture database and remove this directory.' }, null, 2));
  const db = new Db(path.join(dir, 'hub/state.db'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const a = { id: 'ag_desk', runtime: 'claude', role: 'coordinator', ownerId: 'owner', delegatedBy: null, sessionId: 'claude:desk-coordinator', cwd: dir, model: null, label: 'agenthub:coordinator:ag_desk', state: 'working', createdAt: 1000, attemptId: 'at_desk', history: [] };
  const peer = { ...a, id: 'ag_peer', role: 'worker', delegatedBy: a.id, sessionId: null, attemptId: null, state: 'ended' };
  const attempt = { id: a.attemptId, agentId: a.id, kind: 'external', launchId: 'launch-desk', pid: null, state: 'registered', reservedAt: 1000, startedAt: 1000, registeredAt: 1000 };
  const s = { id: a.sessionId, agent: 'claude', agentId: a.id, sessionId: 'desk-coordinator', name: 'Coordinator', cwd: dir, status: 'working', pid: null, statusSource: 'hook', lastEvent: 'Stop', lastEventAt: 1001, hookSeen: true, messages: [], outbox: [], turns: 0, toolCalls: 0, ...session };
  const d = { id: 'd_desk', toAgentId: a.id, fromAgentId: peer.id, kind: 'message', text: 'Pending result for the coordinator', acceptedAt: 1002, attempts: [] };
  d.textHash = crypto.createHash('sha256').update(canonical(renderDelivery(d))).digest('hex');
  db.tx(() => { db.saveAgent(a); db.saveAgent(peer); db.insertAttempt(attempt); db.insertDelivery(d); });
  const alerts = []; const deliveries = [];
  const hub = { db, sessions: { [s.id]: s }, holds: new Map(), mailboxes: new Map(), log() {}, emit() {}, save() {},
    alert(value) { if (!alerts.some((x) => x.key === value.key)) alerts.push(value); },
    resolveAlerts(match) { for (const al of alerts) if (!al.resolved && match(al)) al.resolved = true; },
    releaseHold() {}, deliver: async (...args) => { deliveries.push(args); return 'queued'; }, mcp: { revokeAgent() {} } };
  const agents = hub.agents = new Agents(hub, { launch: { home: dir }, clock: () => 2000, processAlive: () => false, processCommand: () => '', labelThread: async () => ({ ok: true }) });
  let resumes = 0; let launches = 0;
  agents.resume = async () => { resumes += 1; };
  agents.launchAttempt = async () => { launches += 1; };
  const end = () => { s.status = 'ended'; agents.onHook(s, { session_id: s.sessionId, hook_event_name: 'SessionEnd', hub_env: {} }); };
  return { db, hub, agents, agent: agents.agent(a.id), s, d, alerts, deliveries, end, resumes: () => resumes, launches: () => launches };
}

test('an enrolled Desktop conversation that ended waits to be reopened: no CLI resume, one alert, nothing blocked', async (t) => {
  const f = agentFixture(t, { session: { entrypoint: 'claude-desktop', hostSessionId: 'local_desk', desktop: { entrypoint: 'claude-desktop', hostSessionId: 'local_desk', at: 900, seenAt: 1001 } } });
  f.end();
  for (let i = 0; i < 3; i += 1) await f.agents.reconcile('test');
  assert.equal(f.resumes(), 0, 'never continued through a CLI');
  assert.equal(f.launches(), 0);
  assert.equal(f.db.pendingDeliveries(f.agent.id).length, 1, 'the delivery stays pending');
  assert.equal(f.agent.recovery.waitingReopen, true);
  assert.notEqual(f.agent.recovery.blocked, true, 'waiting is not a failed recovery');
  const open = f.alerts.filter((al) => /^agent-reopen:ag_desk:/.test(al.key));
  assert.equal(open.length, 1, 'one alert for the wait, not one per reconcile');
  assert.match(open[0].title, /waits to be reopened in Claude Desktop: 1 pending delivery/);
  assert.match(open[0].detail, /Open "Coordinator" \(desk-coo\) in the Claude Desktop sidebar\./);
  assert.match(open[0].detail, /does not continue a Claude Desktop conversation through a terminal/);
  assert.doesNotMatch(open[0].detail, /claude --resume/);
  assert.equal(f.agent.history.filter((h) => h.event === 'waiting-reopen').length, 1);

  // The conversation is open again (its Stop hook is held): the wait is over and what is pending is dispatched to it.
  f.s.status = 'idle'; f.hub.holds.set(f.s.id, {});
  await f.agents.reconcile('test');
  assert.equal(f.agent.recovery.waitingReopen, undefined);
  assert.ok(f.alerts.every((al) => al.resolved), 'the alert is resolved');
  assert.equal(f.deliveries.length, 1, 'the pending delivery goes to the reopened conversation through the hub');
  assert.equal(f.resumes(), 0);
});

test('the same ended conversation in a terminal, or in an app the hub never saw, is resumed as before', async (t) => {
  for (const session of [{ entrypoint: 'cli' }, {}]) {
    const f = agentFixture(t, { session });
    f.end();
    await f.agents.reconcile('test');
    assert.equal(f.resumes(), 1, JSON.stringify(session));
    assert.equal(f.alerts.filter((al) => /^agent-reopen:/.test(al.key)).length, 0);
  }
});

test('records from before the upgrade: a closed Desktop conversation is still a Desktop one when the hub starts with this code, and a terminal one stays a terminal one', async () => {
  const home = fs.mkdtempSync(path.join(root, 'upgrade-'));
  const env = { PATH: `${path.join(root, 'bin')}${path.delimiter}/usr/bin${path.delimiter}/bin` };
  let U = await startHub({ home, env });
  try {
    await U.hook('claude', 'old-desk', 'SessionStart', { source: 'startup', ...desktop('local_old') });
    await U.hook('claude', 'old-desk', 'SessionEnd', { reason: 'other' });
    await U.hook('claude', 'old-cli', 'SessionStart', { source: 'startup', ...cli() });
    await U.hook('claude', 'old-cli', 'SessionEnd', { reason: 'other' });
    await U.stop();
    // As the version before stored them: the entrypoint and the host id it saw last, and nothing kept apart.
    const db = new DatabaseSync(path.join(home, 'hub', 'state.db'));
    db.exec("UPDATE sessions SET data = json_remove(data, '$.desktop', '$.hubStarted')");
    const stored = Object.fromEntries(db.prepare('SELECT id, data FROM sessions').all().map((r) => [r.id, JSON.parse(r.data)]));
    db.close();
    assert.deepEqual([stored['claude:old-desk'].desktop, stored['claude:old-desk'].entrypoint, stored['claude:old-desk'].hostSessionId], [undefined, 'claude-desktop', 'local_old']);
    U = await startHub({ home, env });
    const sessions = (await U.api('/api/state')).body.sessions;
    const d = sessions.find((s) => s.id === 'claude:old-desk');
    assert.deepEqual([d.app.kind, d.app.label, d.reach.key, d.reach.command, d.identity.state], ['desktop', 'Claude Desktop', 'reopen', null, 'confirmed']);
    assert.match(d.reach.next, /Claude Desktop sidebar/);
    const c = sessions.find((s) => s.id === 'claude:old-cli');
    assert.deepEqual([c.app.kind, c.reach.key, c.reach.command], ['terminal', 'reopen', 'claude --resume old-cli']);
    assert.deepEqual(cliCalls(), [], 'and starting the hub over them launched nothing');
  } finally { await U.stop(); }
});
