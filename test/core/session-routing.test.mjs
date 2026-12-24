// Routing of deliveries between two existing sessions through the hub's one ladder, and the HTTP routes that carry
// them (docs/api.md: Session collaboration). A real hub with every module, synthetic hooks, the bridge credential
// used directly over HTTP. `claude`, `codex` and `gh` are recording stubs: no provider runs and nothing is launched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { startHub, makeRepo, sleep } from '../helpers.mjs';
import { Db } from '../../server/core/db.mjs';
import { redactSecrets } from '../../server/core/identity.mjs';
import { ingestTranscript, recordStopEntry } from '../../server/transport/transcript.mjs';

const PROOF = /"(agenthub-proof:[A-Za-z0-9_.-]+)"/;
const HEADER = /\[agenthub session\] Delivery (sd[0-9a-f]{10}) \(([a-z-]+)\)/g;
const desktop = (host) => ({ hub_env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_HOST_SESSION_ID: host } });

let H, root, calls, credential, folder, parents;
before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-routing-')));
  calls = path.join(root, 'cli-calls.jsonl');
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  // `codex queue` is accepted (Codex holds the text); every other call of a provider CLI fails. All are recorded.
  for (const name of ['claude', 'codex', 'gh']) fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\nconst argv = process.argv.slice(2);\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ bin: ${JSON.stringify(name)}, argv }) + '\\n');\nprocess.exit(${name === 'codex' ? "argv[0] === 'queue' ? 0 : 1" : '1'});\n`, { mode: 0o755 });
  // `ps` shows the real processes, or the parents a test has written down.
  parents = path.join(root, 'parents.txt'); fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh\n[ "$1" = -axo ] && [ -f "${parents}" ] && exec cat "${parents}"\nPATH=/usr/bin:/bin exec ps "$@"\n`, { mode: 0o755 });
  const home = path.join(root, 'hub-home');
  fs.mkdirSync(path.join(home, 'hub', 'mcp'), { recursive: true });
  credential = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(home, 'hub', 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 }); // what `agenthub mcp install` writes
  folder = path.join(root, 'work'); fs.mkdirSync(folder);
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'named-sessions session-routing', root, paths: ['bin/', 'cli-calls.jsonl', 'hub-home/', 'work/', 'repo/'], processes: ['one disposable hub, stopped in after()'], liveHubUsed: false, liveProvidersUsed: false, cleanup: 'Stop the test hub and remove this directory.' }, null, 2));
  H = await startHub({ home, env: { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`, AGENTHUB_HOLD_SECONDS: '2' } });
});
after(async () => { for (const p of running) p.kill(); await H.stop(); fs.rmSync(root, { recursive: true, force: true }); });

/** Processes that stand for Claude chats and CLIs: none runs below another. */
const running = new Set(); const startProcess = () => { const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); running.add(p); return p; };
/** What the hooks of such a process say: the window of the desktop app it names, or none in a terminal. */
const at = (p, host) => ({ cwd: folder, hub_env: { CLAUDE_CODE_ENTRYPOINT: host ? 'claude-desktop' : 'cli', ...(host ? { CLAUDE_CODE_HOST_SESSION_ID: host } : {}), CLAUDE_PID: String(p.pid) } });
const close = async (id, p, where) => { await H.hook('claude', id, 'SessionEnd', { reason: 'other', ...where }); p.kill(); };
/** Its entry in Claude's own list of sessions, which may name the window too. */
const lists = (p, id, host) => { const f = path.join(H.fakeHome, '.claude', 'sessions', `${p.pid}.json`); fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ pid: p.pid, sessionId: id, cwd: folder, status: 'idle', kind: 'interactive', entrypoint: 'claude-desktop', ...(host ? { hostSessionId: host } : {}) })); return f; };
const hubLists = (...entries) => H.until((st) => entries.every(([p, id]) => st.sessions.find((x) => x.id === `claude:${id}`)?.pid === p.pid));
/** What the listener that such a process runs is given. */
const heardBy = async (p, id) => deliveredIn(await (await fetch(`${H.base}/mailbox/claude:${id}?wait=300&listener=listener-of-${p.pid}&pid=${p.pid}`)).text());

/** A call as the MCP bridge makes it: the client credential, and the calling session's proof or handle. */
const as = async (proof, p, body, method = body ? 'POST' : 'GET') => {
  const r = await fetch(`${H.base}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}`, ...(proof ? { 'x-agenthub-proof': proof } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, body: json };
};
const proofIn = (res) => PROOF.exec(JSON.stringify(res.body ?? res).replace(/\\"/g, '"'))?.[1] || null;
/** Start a chat and return the proof its hook context carries. */
const chat = async (agent, id, extra = {}) => { const r = await H.hook(agent, id, 'SessionStart', { source: 'startup', cwd: folder, ...extra }); assert.equal(r.status, 200); const proof = proofIn(r); assert.ok(proof, `${id}: its start carries a proof`); return proof; };
const prompt = (agent, id, text = 'go on', extra = {}) => H.hook(agent, id, 'UserPromptSubmit', { prompt: text, cwd: folder, ...extra });
const stop = (agent, id, text = 'done', extra = {}) => H.hook(agent, id, 'Stop', { last_assistant_message: text, cwd: folder, ...extra });
const session = async (id) => (await H.api(`/api/sessions/${id}`)).body;
const deliveredIn = (res) => [...JSON.stringify(res.body ?? res).matchAll(HEADER)].map((m) => m[1]);
const cliCalls = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((c) => c.bin !== 'gh' && !(c.argv.length === 1 && /^--(help|version)$/.test(c.argv[0])) && !(c.bin === 'codex' && c.argv[0] === 'app-server'));
const assign = (proof, to, more = {}) => as(proof, '/api/collab/assignments', { target: { id: to }, role: 'review', task: 'Look at the change', requestId: crypto.randomUUID(), ...more });
const say = (proof, assignmentId, kind, text, more = {}) => as(proof, `/api/collab/assignments/${assignmentId}/messages`, { requestId: crypto.randomUUID(), kind, text, ...more });
const assignmentOf = async (id) => (await H.api(`/api/collab/assignments/${id}`)).body;

test('the routes take a session by its proof; the owner may list, read and release, and nothing else', async () => {
  const a = await chat('claude', 'rt-a'); const b = await chat('claude', 'rt-b');

  // Who is calling.
  assert.deepEqual([(await as(null, '/api/collab/find', {})).status, (await as(null, '/api/collab/find', {})).body.code], [401, 'identity_required']);
  const forged = await as(`${a.slice(0, -4)}AAAA`, '/api/collab/find', {});
  assert.deepEqual([forged.status, forged.body.code], [403, 'proof_invalid']);
  assert.equal((await as(a, '/api/state')).status, 403, 'the bridge credential reaches no owner route, with a proof either');
  assert.equal((await as(a, '/api/collab/other', {})).status, 403);
  const found = await as(a, '/api/collab/find', { name: 'rt-b' });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.equal((await H.api('/api/collab/find', {})).status, 200, 'the owner may look, without a caller');
  const noCaller = await H.api('/api/collab/assignments', { target: { id: 'claude:rt-b' }, role: 'review', task: 't', requestId: 'owner-1' });
  assert.deepEqual([noCaller.status, noCaller.body.code], [401, 'identity_required'], 'only a session assigns');

  // One assignment, one queued request.
  const res = await assign(a, 'claude:rt-b', { requestId: 'rt-1' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const r = res.body;
  assert.match(r.assignmentId, /^sa[0-9a-f]{10}$/); assert.match(r.deliveryId, /^sd[0-9a-f]{10}$/);
  assert.equal(r.state, 'queued'); assert.equal(r.transport, 'outbox-next-prompt');
  assert.equal(r.reach.key, 'turn', 'an open Claude chat with nothing listening needs a turn');
  const again = await assign(a, 'claude:rt-b', { requestId: 'rt-1' });
  assert.equal(again.body.deliveryId, r.deliveryId); assert.equal(again.body.replayed, true);

  // What the owner and the UI read.
  const state = (await H.api('/api/state')).body;
  const listed = state.collaborations.find((x) => x.id === r.assignmentId);
  assert.ok(listed, 'the state view lists the assignment');
  assert.equal(listed.deliveries, undefined, 'without delivery text');
  assert.equal(listed.caller.id, 'claude:rt-a'); assert.equal(listed.target.id, 'claude:rt-b');
  const pub = state.sessions.find((s) => s.id === 'claude:rt-b');
  assert.equal(pub.collab.open, 1); assert.equal(pub.collab.pending, 1); assert.equal(pub.collab.total, 1);
  assert.equal((await H.api('/api/collab/assignments')).body.items.some((x) => x.id === r.assignmentId), true);
  assert.equal((await assignmentOf(r.assignmentId)).deliveries.length, 1);
  const peek = await as(b, '/api/collab/assignments?sessionId=claude:rt-a');
  assert.deepEqual([peek.status, peek.body.code], [403, 'client_scope'], 'a session lists its own, never another session\'s');

  // It arrives with the target's next prompt, once, and the archived copy carries no proof.
  const turn = await prompt('claude', 'rt-b');
  assert.deepEqual(deliveredIn(turn), [r.deliveryId]);
  assert.deepEqual(deliveredIn(await prompt('claude', 'rt-b', 'more')), []);
  const target = await session('claude:rt-b');
  const row = target.messages.find((m) => m.meta?.linkDeliveryId === r.deliveryId);
  assert.equal(row.kind, 'collab'); assert.equal(row.meta.type, 'collab'); assert.equal(row.meta.assignmentId, r.assignmentId); assert.equal(row.meta.fromSessionId, 'claude:rt-a');
  assert.ok(row.deliveredAt);
  assert.doesNotMatch(JSON.stringify(target.messages), /agenthub-proof:/, 'no proof is archived');
  assert.equal(target.collab.pending, 0);
  assert.equal((await session('claude:rt-a')).messages.some((m) => m.kind === 'collab'), false, 'the sender\'s conversation gets no row');

  // The answer travels the same way; the owner releases.
  const result = await say(proofIn(turn), r.assignmentId, 'result', 'Reviewed: fine.', { replyTo: r.deliveryId });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(deliveredIn(await prompt('claude', 'rt-a')), [result.body.deliveryId]);
  assert.equal((await assignmentOf(r.assignmentId)).deliveries.find((d) => d.id === r.deliveryId).state, 'answered');
  const released = await H.api(`/api/collab/assignments/${r.assignmentId}/release`, { requestId: 'owner-release-1' });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.equal(released.body.state, 'released');
  const late = await say(a, r.assignmentId, 'question', 'One more thing?');
  assert.deepEqual([late.status, late.body.code], [409, 'released']);
});

test('a new assignment is refused before anything is stored: flow, folder, commit', async () => {
  const a = await chat('claude', 'rc-a');
  await chat('claude', 'rc-flow'); await chat('claude', 'rc-partner'); await chat('claude', 'rc-folder');
  const before = (await H.api('/api/collab/assignments')).body.items.length;

  const run = (await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:rc-partner', b: 'claude:rc-flow' }, params: { task: '' }, hold: false })).body;
  const busy = await assign(a, 'claude:rc-flow');
  assert.deepEqual([busy.status, busy.body.code, busy.body.runId], [409, 'flow_conflict', run.id]);
  await H.api(`/api/runs/${run.id}/stop`, {});

  const elsewhere = path.join(root, 'elsewhere');
  const wrong = await assign(a, 'claude:rc-folder', { role: 'implement', cwd: elsewhere, requestId: 'rc-folder-1' });
  assert.deepEqual([wrong.status, wrong.body.code], [409, 'folder_mismatch']);
  assert.equal(wrong.body.requested, elsewhere); assert.equal(wrong.body.reported, folder, 'both paths are named');
  const unreadable = await assign(a, 'claude:rc-folder', { role: 'review', code: { repo: 'x', branch: 'main', base: 'main', commit: 'a'.repeat(40) } });
  assert.deepEqual([unreadable.status, unreadable.body.code, unreadable.body.folder], [409, 'commit_inaccessible', folder]);
  assert.equal((await H.api('/api/collab/assignments')).body.items.length, before, 'nothing was stored');
  assert.equal((await session('claude:rc-folder')).outbox.length, 0, 'and nothing was sent');

  // Corrected, the same request id goes through.
  const right = await assign(a, 'claude:rc-folder', { role: 'implement', cwd: folder, requestId: 'rc-folder-1' });
  assert.equal(right.status, 200, JSON.stringify(right.body));

  // A review is judged by its commit alone: the reviewer may sit in another checkout of the repository than the one the
  // request names, as long as that one has the commit too (session-checkout.test.mjs has the rest).
  const repo = makeRepo(path.join(root, 'repo')); const tree = path.join(root, 'tree');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'side', tree], { cwd: repo });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim();
  await chat('claude', 'rc-reviewer', { cwd: repo });
  const code = { repo, branch: 'main', base: 'main', commit: head };
  const nowhere = await assign(a, 'claude:rc-reviewer', { role: 'review', cwd: folder, code });
  assert.deepEqual([nowhere.status, nowhere.body.code, nowhere.body.field, nowhere.body.folder], [409, 'code_mismatch', 'commit', folder]);
  const review = await assign(a, 'claude:rc-reviewer', { role: 'review', cwd: tree, code });
  assert.equal(review.status, 200, JSON.stringify(review.body));
});

test('one ladder: mailbox, turn boundary, and a closed Desktop chat that is never continued through a CLI', async () => {
  const a = await chat('claude', 'ld-a');

  // An idle chat with a live mailbox poll gets it at once, with the capability to answer.
  await chat('claude', 'ld-mail');
  const poll = fetch(`${H.base}/mailbox/${encodeURIComponent('claude:ld-mail')}?wait=8000`).then((r) => r.json());
  await H.until((s) => s.sessions.find((x) => x.id === 'claude:ld-mail')?.mailbox);
  assert.equal((await session('claude:ld-mail')).reach.key, 'now');
  // The CLI starts a turn with what its listener exits with, and that turn's prompt hook quotes it: only then it is delivered.
  const turn = poll.then((got) => prompt('claude', 'ld-mail', got.text));
  const viaMail = await assign(a, 'claude:ld-mail');
  assert.equal(viaMail.body.transport, 'mailbox'); assert.equal(viaMail.body.state, 'delivered');
  assert.deepEqual(deliveredIn(await turn), [], 'the turn it woke has it already');
  const woke = await poll;
  assert.deepEqual(deliveredIn(woke), [viaMail.body.deliveryId]);
  assert.match(woke.text, /To answer, pass proof "agenthub-proof:/, 'a mailbox wake-up has no hook context: the capability goes with it');
  const answer = await say(proofIn(woke), viaMail.body.assignmentId, 'update', 'On it.', { replyTo: viaMail.body.deliveryId });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));

  // A working chat gets it when its turn ends, as its Stop's continuation.
  await chat('claude', 'ld-busy'); await prompt('claude', 'ld-busy');
  const atStop = await assign(a, 'claude:ld-busy');
  assert.equal(atStop.body.transport, 'outbox-at-stop'); assert.equal(atStop.body.state, 'queued'); assert.equal(atStop.body.reach.key, 'busy');
  const ended = await stop('claude', 'ld-busy');
  assert.equal(ended.body.decision, 'block');
  assert.deepEqual(deliveredIn(ended), [atStop.body.deliveryId]);
  assert.match(ended.body.reason, /To answer, pass proof "agenthub-proof:/);
  assert.doesNotMatch(JSON.stringify((await session('claude:ld-busy')).messages), /agenthub-proof:/);

  // A closed Desktop chat: accepted, waiting for the same id, the receipt says where to reopen it.
  await chat('claude', 'ld-desk', desktop('local_ld')); await H.hook('claude', 'ld-desk', 'SessionEnd', { reason: 'other', cwd: folder });
  const closed = await assign(a, 'claude:ld-desk');
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.state, 'queued'); assert.equal(closed.body.transport, 'outbox-next-prompt');
  assert.equal(closed.body.reach.key, 'reopen'); assert.equal(closed.body.reach.label, 'Reopen in Claude Desktop'); assert.equal(closed.body.reach.command, null);
  assert.match(closed.body.next, /in the Claude Desktop sidebar/);
  assert.equal((await H.api('/api/state')).body.alerts.some((al) => al.sessionId === 'claude:ld-desk'), false, 'a waiting session delivery raises no alert');
  const fork = await H.hook('claude', 'ld-desk-fork', 'SessionStart', { source: 'startup', cwd: folder, ...desktop('local_ld_fork') });
  assert.deepEqual(deliveredIn(fork), [], 'another conversation is not it');
  // Reopening it is no delivery: a start begins no turn. It says what the conversation takes part in, and the
  // request stays queued with what has to happen next.
  const reopened = await H.hook('claude', 'ld-desk', 'SessionStart', { source: 'resume', cwd: folder, ...desktop('local_ld') });
  assert.deepEqual(deliveredIn(reopened), [], 'not with the start');
  assert.match(JSON.stringify(reopened.body), /It has 1 open collaboration/);
  const open = await assignmentOf(closed.body.assignmentId);
  assert.deepEqual([open.deliveries[0].state, open.waiting.reach.key, open.waiting.reach.label], ['queued', 'turn', 'Needs a turn']);
  assert.match(open.waiting.reach.next, /Send any message in ".*" in Claude Desktop/);
  // The mailbox poll that comes with the start takes it: that wakes the conversation, once.
  const wake = await (await fetch(`${H.base}/mailbox/${encodeURIComponent('claude:ld-desk')}?wait=8000`)).json();
  assert.deepEqual(deliveredIn(wake), [closed.body.deliveryId]);
  assert.match(wake.text, /To answer, pass proof "agenthub-proof:/);
  assert.deepEqual((await assignmentOf(closed.body.assignmentId)).deliveries.map((d) => [d.state, d.transport]), [['queued', 'mailbox']], 'its listener has it, no turn began yet');
  assert.deepEqual(deliveredIn(await prompt('claude', 'ld-desk', wake.text, desktop('local_ld'))), []);
  assert.deepEqual((await assignmentOf(closed.body.assignmentId)).deliveries.map((d) => [d.state, d.transport]), [['delivered', 'mailbox']]);
  await stop('claude', 'ld-desk');
  assert.deepEqual(deliveredIn(await prompt('claude', 'ld-desk', 'hello', desktop('local_ld'))), [], 'exactly once');

  // Without a poll (hooks installed without the mailbox): the next prompt carries it, once.
  await chat('claude', 'ld-nopoll', desktop('local_ld_np')); await H.hook('claude', 'ld-nopoll', 'SessionEnd', { reason: 'other', cwd: folder });
  const waiting = await assign(a, 'claude:ld-nopoll');
  assert.deepEqual(deliveredIn(await H.hook('claude', 'ld-nopoll', 'SessionStart', { source: 'resume', cwd: folder, ...desktop('local_ld_np') })), []);
  assert.deepEqual(deliveredIn(await prompt('claude', 'ld-nopoll', 'hello', desktop('local_ld_np'))), [waiting.body.deliveryId]);
  assert.deepEqual(deliveredIn(await stop('claude', 'ld-nopoll')), [], 'exactly once');
  // A compaction inside a turn is read by that turn: there it goes at once. One outside a turn (/compact, or Claude's own
  // while the chat is idle) starts none, so it carries nothing.
  const compact = (id) => H.hook('claude', id, 'SessionStart', { source: 'compact', cwd: folder });
  await chat('claude', 'ld-compact'); await prompt('claude', 'ld-compact');
  const mid = await assign(a, 'claude:ld-compact');
  assert.deepEqual(deliveredIn(await compact('ld-compact')), [mid.body.deliveryId]);
  assert.deepEqual(deliveredIn(await stop('claude', 'ld-compact')), [], 'exactly once');
  const later = await assign(a, 'claude:ld-compact', { new: true });
  assert.deepEqual(deliveredIn(await compact('ld-compact')), []);
  assert.equal((await assignmentOf(later.body.assignmentId)).deliveries[0].state, 'queued');
  assert.deepEqual(deliveredIn(await prompt('claude', 'ld-compact')), [later.body.deliveryId]);
  assert.deepEqual(cliCalls(), [], 'no CLI was started for any of it');
});

test('a held message waits in the outbox: muted until unmuted, and out of a flow\'s turns until the run ends', async () => {
  const a = await chat('claude', 'hd-a');

  // Muted: accepted, not delivered, said so.
  await chat('claude', 'hd-muted');
  await H.api('/api/sessions/claude:hd-muted/mute', { muted: true });
  const quiet = await assign(a, 'claude:hd-muted');
  assert.equal(quiet.status, 200, JSON.stringify(quiet.body));
  assert.equal(quiet.body.transport, 'muted'); assert.equal(quiet.body.state, 'queued'); assert.equal(quiet.body.reach.key, 'muted');
  assert.deepEqual(deliveredIn(await prompt('claude', 'hd-muted')), []);
  await stop('claude', 'hd-muted');
  await H.api('/api/sessions/claude:hd-muted/mute', { muted: false });
  assert.deepEqual(deliveredIn(await prompt('claude', 'hd-muted', 'again')), [quiet.body.deliveryId]);

  // In a flow: an assignment made before the run keeps working, but its messages stay out of the run's turns.
  await chat('claude', 'hd-role'); await chat('claude', 'hd-partner');
  const open = await assign(a, 'claude:hd-role');
  assert.deepEqual(deliveredIn(await prompt('claude', 'hd-role')), [open.body.deliveryId]);
  await stop('claude', 'hd-role');
  const run = (await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:hd-partner', b: 'claude:hd-role' }, params: { task: '' }, hold: false })).body;
  assert.equal(run.status, 'running', JSON.stringify(run));
  const held = await say(a, open.body.assignmentId, 'follow-up', 'One more file, please.');
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.equal(held.body.transport, 'held-flow'); assert.equal(held.body.state, 'queued'); assert.equal(held.body.reach.key, 'flow');
  const role = await session('claude:hd-role');
  assert.equal(role.outbox.filter((it) => it.linkDeliveryId === held.body.deliveryId).length, 1, 'it waits in the outbox');
  // The flow goes on around it: the partner opens, the role gets the flow's instruction and nothing else, and the
  // role's answer is routed although the held message still sits in its outbox.
  await prompt('claude', 'hd-partner', 'start'); await stop('claude', 'hd-partner', 'PARTNER-OPENING');
  const roleTurn = await prompt('claude', 'hd-role', 'flow work');
  assert.match(JSON.stringify(roleTurn.body), /PARTNER-OPENING/, 'the flow\'s instruction arrives');
  assert.deepEqual(deliveredIn(roleTurn), [], 'the held message is not mixed into the role\'s prompt');
  const roleStop = await stop('claude', 'hd-role', 'ROLE-ANSWER');
  assert.deepEqual(deliveredIn(roleStop), [], 'nor handed over as its Stop\'s continuation');
  let routed = false;
  for (let i = 0; i < 40 && !routed; i += 1) { routed = (await session('claude:hd-partner')).outbox.some((it) => /ROLE-ANSWER/.test(it.text)); if (!routed) await sleep(75); }
  assert.ok(routed, 'the role\'s turn was routed to its partner: a held message is no queued input of the flow');
  assert.equal((await assignmentOf(open.body.assignmentId)).deliveries.find((d) => d.id === held.body.deliveryId).state, 'queued');
  await H.api(`/api/runs/${run.id}/stop`, {});
  await sleep(150);
  assert.deepEqual(deliveredIn(await prompt('claude', 'hd-role', 'after the run')), [held.body.deliveryId], 'handed over once the run is over');
  assert.deepEqual(cliCalls(), []);
});

test('an idle Codex thread takes it through its queue: submitted, without a proof in the text, delivered when that turn starts', async () => {
  const a = await chat('claude', 'cq-a');
  await chat('codex', 'cq-thread');
  const res = await assign(a, 'codex:cq-thread');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.transport, 'codex-queue'); assert.equal(res.body.state, 'submitted');
  const queued = cliCalls().filter((c) => c.bin === 'codex' && c.argv[0] === 'queue');
  assert.equal(queued.length, 1, 'one queue submission');
  const text = queued[0].argv.find((x) => x.startsWith('--message=')).slice('--message='.length);
  assert.match(text, new RegExp(res.body.deliveryId));
  assert.doesNotMatch(text, /agenthub-proof:/, 'text Codex holds and echoes carries no proof');
  assert.equal((await assignmentOf(res.body.assignmentId)).deliveries[0].state, 'submitted');
  // The turn starts with exactly that text: delivered now, and its own hook context brings the proof to answer with.
  const turn = await H.hook('codex', 'cq-thread', 'UserPromptSubmit', { prompt: text, cwd: folder });
  assert.ok(proofIn(turn), 'the turn\'s hook context carries the proof');
  assert.equal((await assignmentOf(res.body.assignmentId)).deliveries[0].state, 'delivered');
  assert.doesNotMatch(JSON.stringify((await session('codex:cq-thread')).messages), /agenthub-proof:/);
  assert.equal(cliCalls().filter((c) => !(c.bin === 'codex' && c.argv[0] === 'queue')).length, 0, 'nothing but the queue call');
});

test('a follow-up never overtakes its request in the Codex queue: it goes with the turn that starts with the request', async () => {
  const queueCalls = (thread) => cliCalls().filter((c) => c.bin === 'codex' && c.argv[0] === 'queue' && c.argv.includes(`--thread=${thread}`));
  const messageOf = (call) => call.argv.find((x) => x.startsWith('--message=')).slice('--message='.length);
  const a = await chat('claude', 'ord-a');
  await chat('codex', 'ord-thread');
  const req = await assign(a, 'codex:ord-thread');
  assert.deepEqual([req.status, req.body.state, req.body.transport], [200, 'submitted', 'codex-queue'], JSON.stringify(req.body));
  const more = await say(a, req.body.assignmentId, 'update', 'One more file: look at lib/b.js too.');
  assert.deepEqual([more.status, more.body.state, more.body.transport], [200, 'queued', 'outbox-next-prompt'], JSON.stringify(more.body));
  assert.equal(queueCalls('ord-thread').length, 1, 'one native queue entry at a time: the follow-up is not queued behind it');
  assert.match(more.body.next, /waits behind one Codex already holds, and goes with the turn that starts with that one\. If Codex never runs it .* send the thread a message in Codex\./, 'its sender reads why it waits and how that ends');
  // The person types into that thread before Codex runs the entry: the follow-up is in neither that prompt nor its Stop.
  const own = await prompt('codex', 'ord-thread', 'something of my own');
  assert.deepEqual(deliveredIn(own), [], 'not with a prompt that comes before its request');
  const ownEnd = await stop('codex', 'ord-thread', 'done with that');
  assert.deepEqual([deliveredIn(ownEnd), ownEnd.body.decision], [[], undefined], 'nor as the continuation of that turn');
  assert.deepEqual((await assignmentOf(req.body.assignmentId)).deliveries.map((d) => d.state), ['submitted', 'queued']);
  assert.equal((await session('codex:ord-thread')).pendingCount, 2, 'one in the Codex queue, one in the outbox behind it');
  // Codex runs the entry: that turn starts with the request, and the follow-up goes with it.
  const turn = await prompt('codex', 'ord-thread', messageOf(queueCalls('ord-thread')[0]));
  assert.deepEqual(deliveredIn(turn), [more.body.deliveryId], 'the follow-up arrives with the turn its request starts');
  const after = (await assignmentOf(req.body.assignmentId)).deliveries;
  assert.deepEqual(after.map((d) => [d.state, d.transport]), [['delivered', 'codex-queue'], ['delivered', 'outbox-next-prompt']]);
  assert.ok(after[0].deliveredAt <= after[1].deliveredAt, 'request first');
  assert.equal(queueCalls('ord-thread').length, 1, 'and nothing was submitted twice');

  // Read with the inbox while Codex still holds it: the request has arrived, so what follows it no longer waits.
  const b = await chat('claude', 'ord-b');
  const t2 = await chat('codex', 'ord-read');
  const req2 = await assign(b, 'codex:ord-read');
  assert.equal(req2.body.state, 'submitted', JSON.stringify(req2.body));
  const inbox = await as(t2, '/api/collab/inbox');
  assert.deepEqual([inbox.status, inbox.body.items.map((d) => d.id)], [200, [req2.body.deliveryId]], JSON.stringify(inbox.body));
  const more2 = await say(b, req2.body.assignmentId, 'update', 'And the tests.');
  const next = await prompt('codex', 'ord-read', 'my own prompt');
  assert.deepEqual(deliveredIn(next), [more2.body.deliveryId], 'the follow-up goes with the next prompt');

  // The entry never runs (removed in the app, or its turn started while the hub was down): once a turn has ended and
  // another prompt came next, it is not next in line and holds nothing back any more.
  const c = await chat('claude', 'ord-c');
  await chat('codex', 'ord-lost');
  const req3 = await assign(c, 'codex:ord-lost');
  const more3 = await say(c, req3.body.assignmentId, 'update', 'Still needed.');
  assert.deepEqual([req3.body.state, more3.body.state], ['submitted', 'queued']);
  assert.match((await assignmentOf(req3.body.assignmentId)).deliveries[1].state === 'queued' && (await session('codex:ord-lost')).reach.next, /send the thread a message in Codex/);
  assert.deepEqual(deliveredIn(await prompt('codex', 'ord-lost', 'first of my own')), [], 'the entry may still be next');
  assert.deepEqual(deliveredIn(await stop('codex', 'ord-lost', 'done')), []);
  const passed = await prompt('codex', 'ord-lost', 'second of my own');
  assert.deepEqual(deliveredIn(passed), [more3.body.deliveryId], 'it was not: the newer message waits no longer');
  assert.deepEqual((await assignmentOf(req3.body.assignmentId)).deliveries.map((d) => d.state), ['submitted', 'delivered']);
  assert.equal((await session('codex:ord-lost')).reach.next.includes('waits behind'), false, 'and the thread no longer reads as holding anything back');
  // A request under another assignment is not held behind it either.
  const d = await chat('claude', 'ord-d');
  await stop('codex', 'ord-lost', 'done again');
  const req4 = await assign(d, 'codex:ord-lost');
  assert.deepEqual(deliveredIn(await prompt('codex', 'ord-lost', 'third of my own')), req4.body.state === 'queued' ? [req4.body.deliveryId] : [], JSON.stringify(req4.body));
  assert.equal(queueCalls('ord-lost').length, 1, 'nothing was submitted to Codex a second time while its entry is unaccounted for');
});

test('a compaction right after a start is no duplicate: it brings a fresh proof, and the same start twice is still one', async () => {
  const first = await H.hook('claude', 'dd-chat', 'SessionStart', { source: 'startup', cwd: folder });
  const compacted = await H.hook('claude', 'dd-chat', 'SessionStart', { source: 'compact', cwd: folder });
  const p2 = proofIn(compacted);
  assert.ok(proofIn(first) && p2, 'both carry a proof: the context the first one filled is gone after a compaction');
  assert.equal((await as(p2, '/api/collab/find', {})).status, 200, 'and the one that came with the compaction is accepted');
  assert.equal((await session('claude:dd-chat')).duplicates || 0, 0);
  // Hooks installed twice fire twice with the same input: the second is still dropped.
  const again = await H.hook('claude', 'dd-chat', 'SessionStart', { source: 'compact', cwd: folder });
  assert.deepEqual(again.body, {});
  assert.equal((await session('claude:dd-chat')).duplicates, 1);
  assert.equal((await as(p2, '/api/collab/find', {})).status, 200, 'and it replaced no proof');
});

test('a start is one arrival: what waited for a closed Codex thread goes with its SessionStart, not through the queue, and not again', async () => {
  const a = await chat('claude', 'cs-a');
  await chat('codex', 'cs-thread');
  await H.hook('codex', 'cs-thread', 'SessionEnd', { reason: 'other', cwd: folder });
  const before = cliCalls().length;
  const res = await assign(a, 'codex:cs-thread');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.state, res.body.transport, res.body.reach.key], ['queued', 'outbox-next-prompt', 'reopen']);
  const later = await say(a, res.body.assignmentId, 'follow-up', 'One more thing.');
  assert.equal(later.status, 200, JSON.stringify(later.body));
  const ids = [res.body.deliveryId, later.body.deliveryId];
  // The thread is opened again: the hub wakes its messages inside this hook, and they leave with this hook's answer.
  const start = await H.hook('codex', 'cs-thread', 'SessionStart', { source: 'resume', cwd: folder });
  assert.deepEqual(deliveredIn(start), ids, 'both, once, in order');
  assert.ok(proofIn(start), 'with a proof to answer with');
  assert.deepEqual((await assignmentOf(res.body.assignmentId)).deliveries.map((d) => [d.id, d.state]), ids.map((id) => [id, 'delivered']));
  const turn = await prompt('codex', 'cs-thread', 'continue');
  const end = await stop('codex', 'cs-thread', 'Read both.');
  assert.deepEqual([deliveredIn(turn), deliveredIn(end)], [[], []], 'not again at the next prompt or the turn\'s end');
  await sleep(300); // an idle Codex thread is where the hub would use the queue
  assert.equal(cliCalls().length, before, 'no CLI call at all: an idle thread was not handed the same text through `codex queue`');
  assert.equal((await session('codex:cs-thread')).outbox.length, 0);
});

// ------------------------------------------------------------------ what is recorded
const TICKET = /agenthub-bootstrap:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;
/** Both halves of a secret: a record must not keep one that was cut in the middle either. */
const halves = (secret) => { const [head, tail] = secret.slice(secret.indexOf(':') + 1).split('.'); return [head, tail]; };

test('no session secret rests in a record: a recorded tool call, the transcript cache and the transcript view keep proofs, handles and tickets out', async () => {
  const file = path.join(root, 'sec-a.jsonl'); fs.writeFileSync(file, '');
  const started = await H.hook('claude', 'sec-a', 'SessionStart', { source: 'startup', cwd: folder, transcript_path: file });
  const proof = proofIn(started); const ticket = TICKET.exec(JSON.stringify(started.body))?.[0];
  assert.ok(proof && ticket, 'its start carries a proof and a ticket');
  const handle = `agenthub-session:${crypto.randomBytes(6).toString('hex')}.${crypto.randomBytes(24).toString('base64url')}`; // the shape a role or a coordinator passes with each call
  const secrets = [proof, ticket, handle];
  await chat('claude', 'sec-b');
  // In a run the provider's transcript is cached too, tool arguments included.
  const run = (await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:sec-a', b: 'claude:sec-b' }, params: { task: '' }, hold: false })).body;
  assert.ok(run.id, JSON.stringify(run));
  await prompt('claude', 'sec-a', 'start', { transcript_path: file });

  const at = () => new Date().toISOString();
  const input = { proof, handle, assignmentId: 'sa0000000000', requestId: 'sec-1', kind: 'update', text: 'hello' };
  fs.appendFileSync(file, [
    { type: 'assistant', timestamp: at(), message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'text', text: `Sending it with ${proof}.` }, { type: 'tool_use', id: 'toolu_sec_1', name: 'mcp__agenthub__agenthub_session_send', input }] } },
    { type: 'user', timestamp: at(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_sec_1', content: `refused; the ticket was ${ticket}` }] } },
  ].map((l) => `${JSON.stringify(l)}\n`).join(''));
  const tool = (extra) => H.hook('claude', 'sec-a', 'PostToolUse', { cwd: folder, transcript_path: file, ...extra });
  await tool({ tool_name: 'mcp__agenthub__agenthub_session_send', tool_use_id: 'toolu_sec_1', tool_input: input, tool_response: { error: `refused; the ticket was ${ticket}` } });
  await tool({ tool_name: 'Bash', tool_use_id: 'toolu_sec_2', tool_input: { command: `${'x'.repeat(170)} --proof ${proof}` }, tool_response: 'ok' }); // the one-line summary is cut inside it

  // Everything a reader can reach: the conversation's pages, each message in full, the run's transcript cache, the
  // live transcript view, the public state and the database file itself.
  const page = (await H.api('/api/sessions/claude:sec-a/messages?limit=200')).body;
  const tools = page.items.filter((m) => m.kind === 'tool');
  assert.equal(tools.length, 2, 'both tool calls were recorded');
  const full = []; for (const m of page.items) full.push((await H.api(`/api/messages/${m.id}`)).body);
  const cache = (await H.api(`/api/runs/${run.id}/transcript?limit=200`)).body;
  const view = (await H.api('/api/sessions/claude:sec-a/transcript')).body;
  assert.ok(view.entries.length >= 3, JSON.stringify(view).slice(0, 300));
  const db = path.join(H.tmp, 'hub', 'state.db');
  assert.ok(fs.existsSync(db), 'the database file of this hub');
  const bytes = ['', '-wal'].map((x) => { try { return fs.readFileSync(db + x).toString('latin1'); } catch { return ''; } }).join('\n');
  const all = [JSON.stringify(page), JSON.stringify(full), JSON.stringify(cache), JSON.stringify(view), JSON.stringify((await H.api('/api/state')).body), JSON.stringify(await session('claude:sec-a')), bytes].join('\n');
  for (const secret of secrets) for (const part of [secret, ...halves(secret)]) assert.equal(all.includes(part), false, `kept somewhere: ${secret.slice(0, 22)}… (${part === secret ? 'whole' : 'a half'})`);

  // What was kept says that something was there, and the rest of the call is whole.
  const sent = full.find((m) => m.meta?.id === 'toolu_sec_1');
  const kept = JSON.stringify(sent);
  for (const mark of ['agenthub-proof:…', 'agenthub-session:…', 'agenthub-bootstrap:…', 'sa0000000000', 'hello']) assert.ok(kept.includes(mark), `the recorded call keeps ${mark}: ${kept.slice(0, 400)}`);
  assert.match(tools.find((m) => m.meta?.id === 'toolu_sec_2').text, /^Bash: x+ --proof agenthub-proof:/);
  const cached = JSON.stringify(cache);
  assert.ok(/tool_use/.test(cached) && cached.includes('agenthub-proof:…') && cached.includes('agenthub-bootstrap:…'), `the transcript cache holds the call and its result without them: ${cached.slice(0, 400)}`);
  assert.ok(JSON.stringify(view).includes('agenthub-proof:…'));

  // The proof itself is untouched by any of this.
  assert.equal((await as(proof, '/api/collab/find', { id: 'claude:sec-b' })).status, 200);
  await H.api(`/api/runs/${run.id}/stop`, {});
});

test('a final message is cached without its secrets and still pairs with the transcript\'s copy of it', () => {
  const dir = fs.mkdtempSync(path.join(root, 'stop-entry-'));
  const db = new Db(':memory:');
  const file = path.join(dir, 'claude.jsonl');
  const T = Date.now() - 5000;
  const session = { id: 'claude:stop-entry', agent: 'claude', transcriptPath: file, createdAt: T };
  const proof = `agenthub-proof:${crypto.randomBytes(12).toString('base64url')}.${crypto.randomBytes(16).toString('base64url')}`;
  const final = `Sent with ${proof}. Done.`;
  db.bind('r1', 'a', session.id, { at: T });
  recordStopEntry(db, session, { messageId: 1, text: final, runId: 'r1', role: 'a', redact: redactSecrets });
  fs.writeFileSync(file, `${JSON.stringify({ type: 'assistant', timestamp: new Date(T + 1000).toISOString(), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: final }] } })}\n`);
  assert.equal(ingestTranscript(db, session, { redact: redactSecrets }).added, 1);
  db.matchStopEntries(session.id);
  const withTwins = db.transcript({ runId: 'r1', includeMatched: true }).items;
  assert.deepEqual(withTwins.map((e) => e.text), ['Sent with agenthub-proof:…. Done.', 'Sent with agenthub-proof:…. Done.'].slice(0, withTwins.length));
  assert.equal(JSON.stringify(withTwins).includes(proof.split('.')[1]), false);
  assert.equal(db.transcript({ runId: 'r1' }).items.length, 1, 'the two copies are one reply: the Stop entry found its twin');
  // Without the option nothing changes for other callers.
  const plain = new Db(':memory:');
  plain.bind('r1', 'a', session.id, { at: T });
  recordStopEntry(plain, session, { messageId: 1, text: final, runId: 'r1', role: 'a' });
  assert.equal(plain.transcript({ runId: 'r1', includeMatched: true }).items[0].text, final);
  db.close?.(); plain.close?.();
});

test('a CLI that a Desktop chat\'s shell left behind resumes a closed chat: its message waits for the app, and the first chat keeps its window; a fork is no such CLI', async () => {
  // The shell is gone, so nothing in the process table leads from the CLI to the chat: here none of the processes runs below another.
  const start = startProcess; const nothingIn = (res, when) => assert.deepEqual(deliveredIn(res), [], when);

  const [shell, app, terminal, cli] = [start(), start(), start(), start()]; const inherited = at(cli, 'local_shell');
  const asker = await chat('claude', 'rt-shell', at(shell, 'local_shell')); await prompt('claude', 'rt-shell', 'go on', at(shell, 'local_shell'));
  await chat('claude', 'rt-closed', at(app, 'local_closed')); await close('rt-closed', app, at(app, 'local_closed'));
  await chat('claude', 'rt-term', at(terminal)); await close('rt-term', terminal, at(terminal));
  const sent = (await assign(asker, 'claude:rt-closed')).body; assert.equal(sent.state, 'queued');

  // Claude lists the CLI, and its listener asks, before its first hook has said anything. (Of `rt-listed` the hub knows nothing but its place in this list.)
  const unheard = start(); const files = [lists(cli, 'rt-closed'), lists(unheard, 'rt-listed')]; await hubLists([cli, 'rt-closed'], [unheard, 'rt-listed']);
  assert.deepEqual(await heardBy(cli, 'rt-closed'), [], 'its listener gets nothing');
  nothingIn(await H.hook('claude', 'rt-closed', 'SessionStart', { source: 'resume', ...inherited }), 'nor does its start');
  nothingIn(await prompt('claude', 'rt-closed', 'ask it', inherited), 'nor its prompt'); nothingIn(await stop('claude', 'rt-closed', 'answered', inherited), 'nor its stop');
  const x = await session('claude:rt-closed'); const waiting = (await assignmentOf(sent.assignmentId)).deliveries[0];
  assert.deepEqual([x.app.kind, x.app.lastSeen?.kind, x.desktop.hostSessionId, waiting.state, waiting.transport], ['desktop', 'terminal', 'local_closed', 'queued', 'held-terminal']);
  for (const f of files) fs.rmSync(f); unheard.kill(); await close('rt-closed', cli, inherited);

  // A chat that has always lived in a terminal is no Desktop chat after such a visit.
  const other = start(); await H.hook('claude', 'rt-term', 'SessionStart', { source: 'resume', ...at(other, 'local_shell') });
  const term = await session('claude:rt-term'); assert.deepEqual([term.app.kind, term.desktop], ['terminal', undefined]);
  assert.equal((await session('claude:rt-shell')).identity.state, 'confirmed', 'the first chat still has its window');

  // Reopened in the app, the closed chat gets its message, once.
  const again = at(start(), 'local_closed'); await H.hook('claude', 'rt-closed', 'SessionStart', { source: 'resume', ...again });
  assert.deepEqual(deliveredIn(await prompt('claude', 'rt-closed', 'back', again)), [sent.deliveryId]); nothingIn(await prompt('claude', 'rt-closed', 'more', again), 'once');

  // A fork the app starts in the first window lives in the app, also while the process before it runs. So does one the hub knew without having heard where it
  // lives (only the list named it, or its app named no window), and the first chat when the owner goes back to it.
  const early = start(); const noWindow = { cwd: folder, hub_env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_PID: String(early.pid) } };
  await chat('claude', 'rt-windowless', noWindow); await close('rt-windowless', early, noWindow);
  for (const id of ['rt-fork', 'rt-listed', 'rt-windowless']) {
    await chat('claude', id, { source: 'resume', ...at(start(), 'local_shell') });
    const fork = await session(`claude:${id}`); assert.deepEqual([fork.app.kind, fork.app.lastSeen, fork.identity.state], ['desktop', null, 'confirmed'], id);
  }
  assert.equal((await session('claude:rt-shell')).identity.state, 'uncertain');
  await H.hook('claude', 'rt-shell', 'SessionStart', { source: 'resume', ...at(start(), 'local_shell') });
  const back = await session('claude:rt-shell'); assert.deepEqual([back.app.lastSeen, back.identity.state], [null, 'confirmed']);
});

test('a CLI with nothing above it, as its process starts, is no fork the app started in that window; what parent ids do not prove changes nothing', async (t) => {
  let last = 999_999_000; const id = () => (last += 1); const table = new Map(); t.after(() => fs.rmSync(parents, { force: true }));
  const save = () => fs.writeFileSync(parents, [...table].map(([p, parent]) => `${p} ${parent}\n`).join(''));
  /** A process with these above it, nearest first; the parent of the last one is process 1. */
  const under = (...above) => { const p = id(); [p, ...above].forEach((x, i, all) => table.set(x, all[i + 1] ?? 1)); save(); return p; };
  const app = id(); const byApp = () => under(id(), app); // the app starts each chat through a helper of its own
  const same = (p) => at({ pid: p }, 'local_same');
  const start = (name, p, source = 'resume') => H.hook('claude', name, 'SessionStart', { source, ...same(p) }); const end = (name, p) => H.hook('claude', name, 'SessionEnd', { reason: 'other', ...same(p) });
  const seen = async (name) => { const s = await session(`claude:${name}`); return [s.app.kind, s.app.lastSeen?.kind ?? null, s.desktop?.hostSessionId ?? null]; };
  const [IN_APP, IN_TERMINAL, VISITED] = [['desktop', null, 'local_same'], ['terminal', null, null], ['desktop', 'terminal', 'local_same']];
  const ownsWindow = async (name, when) => assert.equal((await session(`claude:${name}`)).identity.state, 'confirmed', when);

  const before = byApp(); await chat('claude', 'pt-earlier', same(before)); await end('pt-earlier', before);
  let shell = byApp(); const asker = await chat('claude', 'pt-shell', same(shell)); const goOn = () => prompt('claude', 'pt-shell', 'go on', same(shell)); await goOn();
  const again = async (...above) => { shell = above.length ? under(...above) : byApp(); await start('pt-shell', shell); await goOn(); await ownsWindow('pt-shell', 'the first chat is shown again'); };
  const sent = (await assign(asker, 'claude:pt-earlier')).body; assert.equal(sent.state, 'queued');

  // A new conversation of a CLI that was left behind lives in a terminal.
  const cli = under(); await chat('claude', 'pt-new', same(cli)); await prompt('claude', 'pt-new', 'work', same(cli)); assert.deepEqual(await seen('pt-new'), IN_TERMINAL);
  // The conversation this window showed before, continued by one: its message waits until the app opens it again.
  const other = under(); const got = [await start('pt-earlier', other), await prompt('claude', 'pt-earlier', 'ask it', same(other)), await stop('claude', 'pt-earlier', 'answered', same(other))];
  assert.deepEqual([got.flatMap(deliveredIn), await seen('pt-earlier'), (await assignmentOf(sent.assignmentId)).deliveries[0].transport], [[], VISITED, 'held-terminal']);
  await end('pt-earlier', other); await ownsWindow('pt-shell', 'the chat they came from keeps its window');
  const back = byApp(); await start('pt-earlier', back); assert.deepEqual([deliveredIn(await prompt('claude', 'pt-earlier', 'back', same(back))), await seen('pt-earlier')], [[sent.deliveryId], IN_APP]);
  // The app may run a chat without a helper.
  await again(app); const direct = under(); await chat('claude', 'pt-direct', same(direct)); assert.deepEqual(await seen('pt-direct'), IN_TERMINAL);

  const unproven = {
    'a fork the app starts': byApp,
    'a process the table does not have': id,
    'the chat shown has nothing above it either': () => { table.set(shell, 1); return under(); },
    'the chat shown was opened in a terminal last': async () => { await H.hook('claude', 'pt-shell', 'SessionStart', { source: 'resume', cwd: folder, hub_env: { CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PID: String(under(id())) } }); return under(); },
    'the chat shown has ended, and its process id belongs to another program': async () => { await end('pt-shell', shell); table.set(shell, id()); return under(); },
  };
  let n = 0;
  for (const [when, make] of Object.entries(unproven)) {
    await again(); const p = await make(); const fork = `pt-fork-${n += 1}`; await chat('claude', fork, same(p));
    assert.deepEqual(await seen(fork), IN_APP, when); await ownsWindow(fork, when); await end(fork, p);
  }

  // A fork loses the helper above it in the middle of a turn, while the owner is back in the first chat: only the start of a process tells.
  const p = byApp(); await chat('claude', 'pt-turn', same(p)); await again(); table.set(p, 1); save();
  await start('pt-turn', p, 'compact'); assert.deepEqual(await seen('pt-turn'), IN_APP, 'compacted'); await goOn();
  await stop('claude', 'pt-turn', 'done', same(p)); assert.deepEqual(await seen('pt-turn'), IN_APP, 'its turn ends'); await end('pt-turn', p);
  // A script goes on after the first chat was closed, and its CLI takes the window: opened again, the first chat is still the app's.
  await again(); await end('pt-shell', shell); await chat('claude', 'pt-script', same(under(id(), id()))); await again(); assert.deepEqual(await seen('pt-shell'), IN_APP, 'opened again');
});

test('a Desktop chat that so far only Claude\'s list shows running again: its messages wait until that process says where it runs, in a hook or by its window in the list', async () => {
  const shell = startProcess(); const asker = await chat('claude', 'ls-shell', at(shell, 'local_ls')); await prompt('claude', 'ls-shell', 'go on', at(shell, 'local_ls'));
  const sent = async (id) => { const r = await assign(asker, `claude:${id}`); assert.equal(r.body.state, 'queued', id); return r.body.deliveryId; };
  const lastSeen = async (id) => { const s = await session(`claude:${id}`); return [s.app.kind, s.app.lastSeen?.kind ?? null, s.reach.key]; };
  const closed = {}; for (const id of ['silent', 'foreign', 'own', 'editor']) { const p = startProcess(); await chat('claude', `ls-${id}`, at(p, `local_${id}`)); await close(`ls-${id}`, p, at(p, `local_${id}`)); closed[id] = await sent(`ls-${id}`); }
  // This one stays open in the app while a CLI visits it, and ends.
  const open = startProcess(); const visitor = startProcess(); await chat('claude', 'ls-open', at(open, 'local_open')); await H.hook('claude', 'ls-open', 'SessionStart', { source: 'resume', ...at(visitor, 'local_ls') }); await close('ls-open', visitor, at(visitor, 'local_ls'));

  // The app's process is killed, and the listener of the next one asks before the start hook beside it has arrived.
  const [killed, next] = [startProcess(), startProcess()]; await chat('claude', 'ls-killed', at(killed, 'local_killed')); await new Promise((r) => { killed.once('exit', r); killed.kill('SIGKILL'); });
  const early = await sent('ls-killed'); assert.deepEqual(await heardBy(next, 'ls-killed'), [], 'nobody has heard of that process');
  await H.hook('claude', 'ls-killed', 'SessionStart', { source: 'resume', ...at(next, 'local_killed') }); assert.deepEqual(await heardBy(next, 'ls-killed'), [early]);

  await chat('claude', 'ls-nameless', desktop('local_nameless')); // its hooks name no process
  const [silent, foreign, own, plain, nameless] = [startProcess(), startProcess(), startProcess(), startProcess(), startProcess()];
  lists(silent, 'ls-silent'); lists(foreign, 'ls-foreign', 'local_ls'); lists(own, 'ls-own', 'local_own'); lists(open, 'ls-open'); lists(plain, 'ls-plain'); lists(nameless, 'ls-nameless');
  await hubLists([silent, 'ls-silent'], [foreign, 'ls-foreign'], [own, 'ls-own'], [open, 'ls-open'], [plain, 'ls-plain'], [nameless, 'ls-nameless']);

  assert.deepEqual([await heardBy(silent, 'ls-silent'), await lastSeen('ls-silent')], [[], ['desktop', null, 'uncertain']], 'the list names no window: nobody knows');
  assert.deepEqual(deliveredIn(await prompt('claude', 'ls-silent', 'back', at(silent, 'local_silent'))), [closed.silent], 'its own hook ends the doubt');
  assert.deepEqual([await heardBy(foreign, 'ls-foreign'), await lastSeen('ls-foreign')], [[], ['desktop', 'terminal', 'reopen']], 'the window of the chat whose shell started it: a CLI');
  assert.deepEqual(await heardBy(own, 'ls-own'), [closed.own], 'its own window: the app opened it');
  const openGets = await sent('ls-open'); assert.deepEqual(await heardBy(open, 'ls-open'), [openGets], 'the process that ran it in the app all the time');
  for (const [id, p] of [['ls-plain', plain], ['ls-nameless', nameless]]) { const gets = await sent(id); assert.deepEqual(await heardBy(p, id), [gets], `${id}: without hooks that name a process, the list is taken at its word`); }
  // Continued in an editor, which its hooks say.
  const editor = startProcess(); await H.hook('claude', 'ls-editor', 'SessionStart', { source: 'resume', cwd: folder, hub_env: { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode', CLAUDE_PID: String(editor.pid) } });
  assert.deepEqual(await heardBy(editor, 'ls-editor'), [closed.editor]);
});
