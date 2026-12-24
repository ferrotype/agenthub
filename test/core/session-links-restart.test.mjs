// Messages between two sessions across restarts of the real hub: its hooks, outboxes, archive and Codex receipts, killed
// (SIGKILL) at the moments that lose something. The `codex` on its PATH is a stub that records what it was given.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Db } from '../../server/core/db.mjs';
import { startHub } from '../helpers.mjs';

const CALLER = 'codex:caller';

/** Two sessions and one open assignment with its first message committed and not sent: what a hub that died right after the commit leaves. */
function fixture(t, target, { codex = 'exit 0', status = 'idle' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-links-restart-')));
  const bin = path.join(root, 'bin'); const calls = path.join(root, 'codex-calls');
  fs.mkdirSync(bin); fs.mkdirSync(calls);
  // Each call leaves one file with its arguments, the message among them.
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nf=$(mktemp "${calls}/XXXXXX")\nprintf '%s\\n' "$*" > "$f"\n${codex}\n`, { mode: 0o755 });
  for (const name of ['claude', 'gh']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${root}/other-calls"\nexit 1\n`, { mode: 0o755 });
  const db = new Db(path.join(root, 'hub', 'state.db'));
  const at = Date.now();
  const session = (id) => { const [agent, sessionId] = id.split(':'); return { id, agent, sessionId, name: `The ${sessionId}`, project: 'fixture', cwd: root, status: id === target ? status : 'idle', muted: false, outbox: [], messages: [], createdAt: at, lastEventAt: at }; };
  db.persist({ sessions: Object.fromEntries([CALLER, target].map((id) => [id, session(id)])), runs: {}, alerts: [], repos: {}, digest: null, msgSeq: 0 });
  db.insertAssignment({ id: 'sa0000000001', callerId: CALLER, targetId: target, role: 'review', task: 'Look at the totals.', cwd: root, requestId: 'r', requestHash: 'h', createdAt: at });
  db.insertLinkDelivery({ id: 'sd0000000001', assignmentId: 'sa0000000001', fromId: CALLER, fromTitle: 'The caller', toId: target, kind: 'request', text: 'Look at the totals.', acceptedAt: at });
  db.close();
  const f = { root, hubs: [], calls: () => fs.readdirSync(calls).map((name) => fs.readFileSync(path.join(calls, name), 'utf8')).filter((c) => c.startsWith('queue')) };
  f.start = async (env = {}) => { const H = await startHub({ home: root, env: { PATH: `${bin}:/usr/bin:/bin`, AGENTHUB_CODEX_DISCOVER_DAYS: '0', AGENTHUB_AGENT_RECONCILE_SECONDS: '1', ...env } }); f.hubs.push(H); return H; };
  f.kill = (H) => new Promise((resolve) => { H.child.once('exit', resolve); H.child.kill('SIGKILL'); });
  f.assignment = async (H) => (await H.api('/api/state')).body.collaborations.find((a) => a.id === 'sa0000000001');
  f.until = async (H, pred) => { for (let i = 0; i < 100; i++) { const a = await f.assignment(H); if (pred(a)) return a; await sleep(50); } assert.fail(`still ${JSON.stringify(await f.assignment(H))}\n${H.log()}`); };
  f.archived = () => { const x = new Db(path.join(root, 'hub', 'state.db')); try { return x.db.prepare("SELECT text, delivered_at FROM messages WHERE kind = 'collab'").all().map((r) => ({ ...r })); } finally { x.close(); } };
  t.after(async () => { for (const H of f.hubs) await H.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  return f;
}
const count = (r) => (JSON.stringify(r.body).match(/\[agenthub session\] Delivery sd0000000001 /g) || []).length;

describe('across restarts of the hub', { concurrency: 2 }, () => {
test('a request committed before the hub died is delivered once, even when the next hub is killed before it saved its outbox', { timeout: 60_000 }, async (t) => {
  const f = fixture(t, 'claude:target');
  let H = await f.start();
  await f.until(H, (a) => a.last.transport === 'outbox-next-prompt');
  await f.kill(H);
  H = await f.start();
  const a = await f.until(H, (x) => x.last.transport === 'outbox-next-prompt');
  assert.deepEqual([a.last.state, a.waiting.on, a.waiting.reach.key, a.pending], ['queued', 'claude:target', 'turn', 1]);
  await sleep(1300); // a reconcile passes
  const got = await H.hook('claude', 'target', 'UserPromptSubmit', { prompt: 'continue', cwd: f.root });
  assert.equal(count(got), 1, JSON.stringify(got.body));
  assert.deepEqual([(await f.assignment(H)).last.state, (await f.assignment(H)).waiting], ['delivered', null]);
  await f.kill(H); // the outbox on disk may still hold the copy
  H = await f.start();
  const later = [await H.hook('claude', 'target', 'Stop', { last_assistant_message: 'Done.', stop_hook_active: false }), await H.hook('claude', 'target', 'SessionStart', { source: 'resume' }), await H.hook('claude', 'target', 'UserPromptSubmit', { prompt: 'and now?' })];
  assert.deepEqual(later.map(count), [0, 0, 0]);
  await H.stop();
  assert.equal(f.archived().length, 1, 'the conversation shows it once');
  assert.ok(f.archived()[0].delivered_at);
  assert.equal(fs.existsSync(path.join(f.root, 'other-calls')) && /claude/.test(fs.readFileSync(path.join(f.root, 'other-calls'), 'utf8')), false, 'no conversation was started or resumed');
});

test('a hub killed while `codex queue` runs does not send the message again, says so, and records it when a turn starts with it', { timeout: 60_000 }, async (t) => {
  const f = fixture(t, 'codex:target', { codex: '[ "$1" = queue ] && exec sleep 5\nexit 0' });
  let H = await f.start();
  for (let i = 0; i < 100 && !f.calls().length; i++) await sleep(50);
  assert.equal(f.calls().length, 1);
  await f.kill(H);
  H = await f.start();
  const a = await f.until(H, (x) => x.last.state === 'submitted');
  assert.deepEqual([a.last.uncertain, a.last.transport, a.waiting.uncertain, a.waiting.on], [true, 'codex-queue', true, 'codex:target']);
  await sleep(1300);
  await H.hook('codex', 'target', 'SessionStart', { source: 'resume' });
  assert.equal(f.calls().length, 1, 'Codex may have it: one call, ever');
  assert.equal((await f.assignment(H)).last.state, 'submitted');
  const [{ text }] = f.archived();
  await H.hook('codex', 'target', 'UserPromptSubmit', { prompt: text, turn_id: 't1' });
  const b = await f.assignment(H);
  assert.deepEqual([b.last.state, b.last.uncertain, b.waiting], ['delivered', undefined, null]);
  assert.equal(f.calls().length, 1);
});

/** A closed conversation whose message waits for it: reconciles pass, and nothing goes out. */
async function closed(t, target) {
  const f = fixture(t, target, { status: 'ended' });
  const H = await f.start();
  const a = await f.until(H, (x) => x.last.transport === 'outbox-next-prompt');
  assert.deepEqual([a.last.state, a.waiting.reach.key], ['queued', 'reopen']);
  await sleep(1300);
  return { f, H };
}
/** The hub dies right after the handoff, before it saved its outbox. The next one knows, and hands nothing over again. */
async function killedAfterHandoff(f, H, agent) {
  await f.kill(H);
  H = await f.start();
  const a = await f.assignment(H);
  assert.deepEqual([a.last.state, a.waiting], ['delivered', null]);
  const hook = (event, more) => H.hook(agent, 'target', event, more);
  const later = [await hook('Stop', { last_assistant_message: 'Done.', stop_hook_active: false }), ...(agent === 'claude' ? [await H.api('/mailbox/claude:target?wait=300')] : []), await hook('UserPromptSubmit', { prompt: 'and now?' }), await hook('SessionStart', { source: 'resume' })];
  assert.deepEqual(later.map(count), later.map(() => 0));
  await H.stop();
  assert.deepEqual([f.archived().length, !!f.archived()[0].delivered_at, f.calls()], [1, true, []]);
}

test('a closed Codex thread gets its message once, with the start that reopens it, also when the hub is killed right after', { timeout: 60_000 }, async (t) => {
  const { f, H } = await closed(t, 'codex:target');
  assert.equal(count(await H.hook('codex', 'target', 'SessionStart', { source: 'resume', cwd: f.root })), 1);
  await killedAfterHandoff(f, H, 'codex');
});

// A start begins no turn in Claude Code, so it hands nothing over: the message waits for the chat's listener or its next prompt.
// What a listener takes is handed over once the turn it wakes begins: the CLI fires the prompt hook with that text.
for (const [taker, noted, take] of [
  ['its listener', true, async (H, f) => { const woken = await H.api('/mailbox/claude:target?wait=3000'); await H.hook('claude', 'target', 'UserPromptSubmit', { prompt: woken.body.text, cwd: f.root }); return woken; }],
  ['its first prompt', false, (H, f) => H.hook('claude', 'target', 'UserPromptSubmit', { prompt: 'continue', cwd: f.root })],
]) test(`a reopened Claude chat keeps its message through a killed hub, and ${taker} gets it once, also when the next hub is killed right after`, { timeout: 60_000 }, async (t) => {
  let { f, H } = await closed(t, 'claude:target');
  assert.equal(count(await H.hook('claude', 'target', 'SessionStart', { source: 'resume', cwd: f.root })), 0);
  const open = await f.assignment(H);
  assert.deepEqual([open.last.state, open.waiting.reach.key], ['queued', 'turn'], 'opening the chat is no delivery');
  if (noted) await sleep(500); // the hub saves the start a moment later; without that the next one still takes the chat for closed
  await f.kill(H);
  H = await f.start();
  assert.equal((await f.assignment(H)).last.state, 'queued');
  assert.equal(count(await take(H, f)), 1);
  await killedAfterHandoff(f, H, 'claude');
});
});
