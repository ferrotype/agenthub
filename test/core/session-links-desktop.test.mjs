// Messages between sessions when a Desktop window shows another conversation, a listener comes back, a turn fails, a closed
// chat is opened again, or the hub is restarted or upgraded. Real hub, synthetic hooks and the real listener
// (hooks/mailbox.mjs); every CLI on its PATH is a stub that records its calls. No provider and no live hub.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Db } from '../../server/core/db.mjs';
import { canonical, renderDelivery } from '../../server/core/delegation.mjs';
import { startHub } from '../helpers.mjs';

const MAILBOX = fileURLToPath(new URL('../../hooks/mailbox.mjs', import.meta.url));
const credential = crypto.randomBytes(32).toString('hex');
const proofs = new Map();
const roots = []; const hubs = []; const listeners = [];
let H, root, env;

/** A home of its own, with stub CLIs that leave a line per call. */
function place() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-links-desktop-'))); roots.push(dir);
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  for (const name of ['claude', 'codex', 'gh']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${dir}/calls"\nexit 0\n`, { mode: 0o755 });
  return { dir, env: { PATH: `${bin}:/usr/bin:/bin`, AGENTHUB_CODEX_DISCOVER_DAYS: '0', AGENTHUB_AGENT_RECONCILE_SECONDS: '1' }, calls: () => (fs.existsSync(`${dir}/calls`) ? fs.readFileSync(`${dir}/calls`, 'utf8').split('\n').filter((l) => /^(claude|codex) /.test(l)) : []) };
}
const start = async (options) => { const hub = await startHub(options); hubs.push(hub); return hub; };
/** The next hub, at the same address and from the same records. */
const restart = async () => { const { port, calls } = H; await H.stop(); H = Object.assign(await start({ home: root, env, port }), { calls }); };

before(async () => {
  let calls; ({ dir: root, env, calls } = place());
  fs.mkdirSync(path.join(root, 'hub', 'mcp'), { recursive: true });
  fs.writeFileSync(path.join(root, 'hub', 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 });
  H = await start({ home: root, env });
  H.calls = calls;
  await hook('asker', 'SessionStart', { source: 'startup' }); await hook('asker', 'UserPromptSubmit', { prompt: 'go' });
});
after(async () => { for (const p of listeners) p.kill('SIGKILL'); for (const hub of hubs) await hub.stop(); for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }); });

const inWindow = (id) => ({ hub_env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_HOST_SESSION_ID: id } });
const deliveries = (text) => [...text.matchAll(/\[agenthub session\] Delivery (sd[0-9a-f]{10}) /g)].map((m) => m[1]);
/** A hook of a Claude conversation. → the session deliveries it is handed */
async function hook(id, event, more = {}) {
  const text = JSON.stringify((await H.hook('claude', id, event, { cwd: root, ...more })).body);
  const [, proof] = /(agenthub-proof:[\w-]+\.[\w-]+)/.exec(text) || []; if (proof) proofs.set(id, proof);
  return deliveries(text);
}
/**
 * The listener that Claude Code runs beside a conversation. It ends with code 2 and a text to wake the chat with it.
 * `woken()` → the deliveries in that text, or null when it is still waiting after `ms`
 */
function listen(id) {
  const p = spawn(process.execPath, [MAILBOX, 'claude'], { env: { PATH: process.env.PATH, HOME: root, AGENTHUB_URL: H.base }, stdio: ['pipe', 'ignore', 'pipe'] });
  listeners.push(p);
  p.stdin.end(JSON.stringify({ session_id: id, hook_event_name: 'SessionStart' }));
  let text = ''; p.stderr.on('data', (c) => { text += c; });
  const end = new Promise((resolve) => p.on('close', (code) => resolve(code === 2 ? deliveries(text) : `ended with ${code}`)));
  return { woken: (ms = 15_000) => Promise.race([end, sleep(ms, null, { ref: false })]), pause: () => p.kill('SIGSTOP'), resume: () => p.kill('SIGCONT') };
}
const session = async (id) => (await H.api(`/api/sessions/claude:${id}`)).body;
async function listening(id) { const listener = listen(id); for (let i = 0; i < 600 && !(await session(id)).mailbox; i++) await sleep(25); assert.equal((await session(id)).mailbox, true); return listener; }
async function call(where, body) {
  const res = await fetch(`${H.base}/api/collab/assignments${where}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}`, 'x-agenthub-proof': proofs.get('asker') }, body: JSON.stringify({ requestId: crypto.randomUUID(), ...body }) });
  const r = await res.json(); assert.equal(res.status, 200, JSON.stringify(r)); return r;
}
const assign = (to) => call('', { target: { id: `claude:${to}` }, role: 'review', task: 'Look at the totals.' });
const followUp = (a) => call(`/${a.assignmentId}/messages`, { kind: 'follow-up', text: 'And at the tax.' });

test('after a restart of the hub, a chat whose window was last seen under another id gets what waited as soon as its own listener is back, in order', async () => {
  await hook('held', 'SessionStart', { source: 'startup', ...inWindow('w-held') });
  const listener = await listening('held');
  await hook('held-next', 'SessionStart', { source: 'startup', ...inWindow('w-held') });
  assert.equal((await session('held')).identity.state, 'confirmed', 'only this conversation listens under this id');
  listener.pause(); await restart(); // both messages come before the listener has found the new hub
  const a = await assign('held'); const b = await followUp(a);
  assert.deepEqual([a, b].map((m) => [m.state, m.transport, m.reach.key]), Array(2).fill(['queued', 'held-uncertain', 'uncertain']));
  listener.resume();
  assert.deepEqual(await listener.woken(), [a.deliveryId, b.deliveryId], 'the hub does not call the chat reachable and keep its messages');
  assert.deepEqual(await hook('held', 'Stop', { last_assistant_message: 'ok', ...inWindow('w-held') }), []);
});

test('a conversation that is over does not take its window back from the one that is open there', async () => {
  const confirmed = async (id) => (await session(id)).identity.state;
  await hook('over', 'SessionStart', { source: 'startup', ...inWindow('w-swap') });
  await hook('open', 'SessionStart', { source: 'startup', ...inWindow('w-swap') });
  // The app reports the end of the first one after the start of the second, and its last tool callback later still.
  await hook('over', 'SessionEnd', { reason: 'other', ...inWindow('w-swap') });
  assert.equal(await confirmed('open'), 'confirmed', 'after a late SessionEnd');
  await hook('over', 'PostToolUse', { tool_name: 'Bash', tool_use_id: 'toolu_late', ...inWindow('w-swap') });
  assert.equal(await confirmed('open'), 'confirmed', 'after a late tool callback');
  const a = await assign('open');
  assert.notEqual(a.transport, 'held-uncertain');
  assert.deepEqual(await hook('open', 'UserPromptSubmit', { prompt: 'hi', ...inWindow('w-swap') }), [a.deliveryId]);
  await hook('open', 'Stop', { last_assistant_message: 'ok', ...inWindow('w-swap') });
  await hook('over', 'PostToolUse', { tool_name: 'Bash', tool_use_id: 'toolu_later', ...inWindow('w-swap') });

  await restart();
  assert.equal(await confirmed('open'), 'confirmed', 'also for a hub that starts from the records');
});

test('a chat that shared its window with one the owner has forgotten is not in doubt because of it', async () => {
  await hook('kept', 'SessionStart', { source: 'startup', ...inWindow('w-forget') });
  await hook('forgotten', 'SessionStart', { source: 'startup', ...inWindow('w-forget') });
  assert.equal((await session('kept')).identity.state, 'uncertain');
  assert.equal((await H.api('/api/sessions/claude:forgotten', undefined, 'DELETE')).status, 200);
  assert.equal((await session('kept')).identity.state, 'confirmed');
});

test('what waits goes before what comes later, also when a failed turn leaves it waiting beside an open listener', async () => {
  await hook('failed', 'SessionStart', { source: 'startup', ...inWindow('w-failed') });
  const listener = await listening('failed');
  await hook('failed', 'UserPromptSubmit', { prompt: 'work', ...inWindow('w-failed') });
  const older = await assign('failed');
  assert.deepEqual([older.state, older.transport], ['queued', 'outbox-at-stop']);
  await hook('failed', 'StopFailure', { error: 'overloaded_error', ...inWindow('w-failed') });
  const newer = await followUp(older);
  assert.deepEqual(await listener.woken(), [older.deliveryId, newer.deliveryId], 'both, in the order they were written');
  assert.deepEqual(await hook('failed', 'Stop', { last_assistant_message: 'ok', ...inWindow('w-failed') }), [], 'and once');
});

test('a closed Desktop chat that is opened again takes up what waited without anyone typing, once and without a CLI', async () => {
  await hook('closed', 'SessionStart', { source: 'startup', ...inWindow('w-closed') });
  await hook('closed', 'SessionEnd', { reason: 'other', ...inWindow('w-closed') });
  const a = await assign('closed');
  assert.deepEqual([a.state, a.reach.key], ['queued', 'reopen']);
  // Context that a start hook adds begins no turn. The listener that the chat starts next does.
  const atStart = await hook('closed', 'SessionStart', { source: 'resume', ...inWindow('w-closed') });
  assert.deepEqual([atStart, await listen('closed').woken()], [[], [a.deliveryId]], 'its listener wakes it with the message');
  assert.equal((await session('closed')).status, 'working');
  assert.deepEqual([await hook('closed', 'Stop', { last_assistant_message: 'ok', ...inWindow('w-closed') }), await hook('closed', 'UserPromptSubmit', { prompt: 'hi', ...inWindow('w-closed') })], [[], []], 'and it does not come again');
  assert.deepEqual(H.calls(), []);
});

test('a closed Desktop chat without a listener gets what waited with its first prompt', async () => {
  await hook('silent', 'SessionStart', { source: 'startup', ...inWindow('w-silent') });
  await hook('silent', 'SessionEnd', { reason: 'other', ...inWindow('w-silent') });
  const a = await assign('silent');
  assert.deepEqual(await hook('silent', 'SessionStart', { source: 'resume', ...inWindow('w-silent') }), []);
  const [now] = (await H.api('/api/state')).body.collaborations.filter((x) => x.id === a.assignmentId);
  assert.deepEqual([now.waiting.state, now.waiting.reach.key, now.waiting.reach.label], ['queued', 'turn', 'Needs a turn'], 'until then it is not called delivered');
  assert.deepEqual(await hook('silent', 'UserPromptSubmit', { prompt: 'hi', ...inWindow('w-silent') }), [a.deliveryId]);
  assert.deepEqual(await hook('silent', 'Stop', { last_assistant_message: 'ok', ...inWindow('w-silent') }), []);
});

test('a delegated CLI worker recorded before the upgrade is continued through its CLI, whatever environment its hub had', async () => {
  const p = place(); const at = Date.now() - 60_000; const id = crypto.randomUUID();
  const db = new Db(path.join(p.dir, 'hub', 'state.db'));
  // A hub that was started from a shell inside Claude Desktop handed its own variables down to the workers it launched.
  const worker = { id: `claude:${id}`, agent: 'claude', sessionId: id, name: 'worker', project: 'p', cwd: p.dir, status: 'ended', agentId: 'ag-worker', entrypoint: 'claude-desktop', hostSessionId: 'local_hub_ran_here', muted: false, hookSeen: true, outbox: [], messages: [], createdAt: at, lastEventAt: at };
  db.persist({ sessions: { [worker.id]: worker }, runs: {}, alerts: [], repos: {}, digest: null, msgSeq: 0 });
  const agent = (agentId, role, x) => ({ id: agentId, runtime: 'claude', role, ownerId: 'owner', sessionId: null, cwd: p.dir, model: null, label: `agenthub:${role}:${agentId}`, state: 'working', createdAt: at, attemptId: null, history: [], ...x });
  const d = { id: 'dl-1', toAgentId: 'ag-worker', fromAgentId: 'ag-coord', kind: 'message', text: 'One more thing to check.', acceptedAt: at + 5, attempts: [] };
  d.textHash = crypto.createHash('sha256').update(canonical(renderDelivery(d))).digest('hex');
  db.tx(() => {
    db.saveAgent(agent('ag-coord', 'coordinator')); db.saveAgent(agent('ag-worker', 'worker', { sessionId: worker.id, delegatedBy: 'ag-coord', attemptId: 'at-1' }));
    db.insertAttempt({ id: 'at-1', agentId: 'ag-worker', kind: 'launch', launchId: 'l-1', state: 'registered', reservedAt: at, startedAt: at, registeredAt: at }); db.updateAttempt('at-1', { state: 'exited', exitedAt: at + 10, exit: { code: 0 } });
    db.insertTask({ id: 'task-one', workerId: 'ag-worker', coordinatorId: 'ag-coord', requestId: 'spawn-one', prompt: 'fixture work', state: 'open', createdAt: at }); db.insertDelivery(d);
  });
  db.db.exec('DROP TABLE session_deliveries; DROP TABLE session_assignments; PRAGMA user_version = 15'); // as the last version left it
  db.close();
  const hub = await start({ home: p.dir, env: p.env });
  for (let i = 0; i < 300 && !p.calls().some((c) => c.includes(id)); i++) await sleep(50);
  const state = (await hub.api('/api/state')).body;
  assert.equal(state.sessions.find((s) => s.id === worker.id).app.kind, 'terminal');
  assert.ok(p.calls().some((c) => c.startsWith('claude ') && c.includes(id)), 'its pending delivery continues it');
  assert.equal(state.alerts.some((x) => /reopened in Claude Desktop/.test(x.title)), false);
});
