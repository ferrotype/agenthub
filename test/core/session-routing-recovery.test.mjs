// Session deliveries where the hub's other relationships and a crash come in: a coordinator and its worker
// (docs/delegation.md), and a Codex queue receipt a hub was killed over. Each test owns a disposable hub on a seeded
// or reused home; `claude`, `codex` and `gh` are recording stubs. No provider runs and nothing is launched.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startHub, sleep } from '../helpers.mjs';
import { Db } from '../../server/core/db.mjs';

const PROOF = /"(agenthub-proof:[A-Za-z0-9_.-]+)"/;
const HEADER = /\[agenthub session\] Delivery (sd[0-9a-f]{10}) \(([a-z-]+)\)/g;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-recovery-')));
fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'named-sessions session-routing-recovery', root, paths: ['<test>/bin/', '<test>/cli-calls.jsonl', '<test>/hub/', '<test>/HOME/'], processes: ['one disposable hub per test (two in turn for the crash test), stopped or killed by the test'], liveHubUsed: false, liveProvidersUsed: false, cleanup: 'Stop the test hubs and remove this directory.' }, null, 2));
const hubs = new Set();
after(async () => { for (const H of hubs) await H.stop().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });

/** A home of its own: recording CLI stubs (`codex queue` is accepted, everything else fails) and the bridge credential. */
function fixture(name, { installed = true } = {}) {
  const home = path.join(root, name); const bin = path.join(home, 'bin'); const calls = path.join(home, 'cli-calls.jsonl');
  fs.mkdirSync(bin, { recursive: true });
  for (const cli of ['claude', 'codex', 'gh']) fs.writeFileSync(path.join(bin, cli), `#!${process.execPath}\nconst argv = process.argv.slice(2);\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ bin: ${JSON.stringify(cli)}, argv }) + '\\n');\nprocess.exit(${cli === 'codex' ? "argv[0] === 'queue' ? 0 : 1" : '1'});\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(home, 'hub', 'mcp'), { recursive: true });
  const credential = crypto.randomBytes(32).toString('hex');
  const install = () => fs.writeFileSync(path.join(home, 'hub', 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 }); // what `agenthub mcp install` writes
  if (installed) install();
  const folder = path.join(home, 'work'); fs.mkdirSync(folder);
  const env = { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`, AGENTHUB_HOLD_SECONDS: '1', AGENTHUB_CODEX_DISCOVER_DAYS: '0' };
  const queued = (thread) => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
    .filter((c) => c.bin === 'codex' && c.argv[0] === 'queue' && c.argv.includes(`--thread=${thread}`)).map((c) => c.argv.find((x) => x.startsWith('--message=')).slice('--message='.length));
  return { home, folder, env, credential, install, queued };
}

/** The calls of one hub: hooks as its sessions make them, the collaboration routes as the bridge makes them. */
function client(H, fx) {
  const as = async (proof, p, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(`${H.base}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${fx.credential}`, ...(proof ? { 'x-agenthub-proof': proof } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  };
  const hook = (agent, id, ev, extra = {}) => H.hook(agent, id, ev, { cwd: fx.folder, ...extra });
  const proofIn = (res) => PROOF.exec(JSON.stringify(res.body ?? res).replace(/\\"/g, '"'))?.[1] || null;
  return {
    as, hook, proofIn,
    prompt: (agent, id, text = 'go on') => hook(agent, id, 'UserPromptSubmit', { prompt: text }),
    stop: (agent, id, text = 'done') => hook(agent, id, 'Stop', { last_assistant_message: text }),
    deliveredIn: (res) => [...JSON.stringify(res.body ?? res).matchAll(HEADER)].map((m) => m[1]),
    assign: (proof, to, more = {}) => as(proof, '/api/collab/assignments', { target: { id: to }, role: 'review', task: 'Look at the change', requestId: crypto.randomUUID(), ...more }),
    say: (proof, assignmentId, kind, text, more = {}) => as(proof, `/api/collab/assignments/${assignmentId}/messages`, { requestId: crypto.randomUUID(), kind, text, ...more }),
    assignment: async (id) => (await H.api(`/api/collab/assignments/${id}`)).body,
    session: async (id) => (await H.api(`/api/sessions/${id}`)).body,
    state: async () => (await H.api('/api/state')).body,
  };
}
const start = async (fx) => { const H = await startHub({ home: fx.home, env: fx.env }); hubs.add(H); return H; };
const kill = (H) => new Promise((done) => { hubs.delete(H); H.child.once('exit', done); H.child.kill('SIGKILL'); });

test('a coordinator works with other conversations while its worker runs, and no other conversation takes a turn of that worker', async () => {
  const fx = fixture('worker');
  // What a hub holds once a coordinator delegated one task: its conversation, the worker's, the two agents and the open task.
  const at = Date.now();
  const ids = { coord: 'claude:wk-coord', worker: 'claude:wk-worker', other: 'claude:wk-other', early: 'claude:wk-early' };
  const S = (id, name, x = {}) => ({ id, agent: 'claude', sessionId: id.split(':')[1], name, project: 'work', cwd: fx.folder, status: 'idle', muted: false, outbox: [], messages: [], createdAt: at, lastEventAt: at, hookSeen: true, ...x });
  const db = new Db(path.join(fx.home, 'hub', 'state.db'));
  db.persist({ sessions: { [ids.coord]: S(ids.coord, 'Coordinator', { agentId: 'agcoord0001' }), [ids.worker]: S(ids.worker, 'Worker', { agentId: 'agworker001', status: 'working' }), [ids.other]: S(ids.other, 'Other'), [ids.early]: S(ids.early, 'Early') }, runs: {}, alerts: [], repos: {}, digest: null, msgSeq: 0 });
  const agent = (id, role, sessionId, x = {}) => ({ id, runtime: 'claude', role, ownerId: 'owner', sessionId, cwd: fx.folder, model: null, label: `agenthub:${role}:${id}`, state: 'working', createdAt: at, attemptId: `at-${id}`, history: [], ...x });
  db.tx(() => {
    for (const a of [agent('agcoord0001', 'coordinator', ids.coord), agent('agworker001', 'worker', ids.worker, { delegatedBy: 'agcoord0001' })]) {
      db.saveAgent(a);
      db.insertAttempt({ id: a.attemptId, agentId: a.id, kind: a.role === 'worker' ? 'launch' : 'external', launchId: `l-${a.id}`, state: 'registered', reservedAt: at, startedAt: at, registeredAt: at });
    }
    db.insertTask({ id: 'twk00001', workerId: 'agworker001', coordinatorId: 'agcoord0001', requestId: 'spawn-1', prompt: 'fixture work', state: 'open', createdAt: at });
    // A request that was accepted for the worker's conversation before this rule (no route makes one now).
    db.insertAssignment({ id: 'sa00000000e1', callerId: ids.early, targetId: ids.worker, role: 'review', task: 'An earlier request', cwd: fx.folder, requestId: 'early-1', requestHash: 'h', createdAt: at });
    db.insertLinkDelivery({ id: 'sd00000000e1', assignmentId: 'sa00000000e1', fromId: ids.early, fromTitle: 'Early', toId: ids.worker, kind: 'request', text: 'An earlier request', acceptedAt: at });
  });
  db.close();
  const H = await start(fx); const c = client(H, fx);
  const launched = { hub_env: { AGENTHUB_LAUNCH_ID: 'l-agworker001' } }; // a hub-launched process names its attempt in every hook
  const workerAgent = async () => (await c.state()).agents.find((a) => a.id === 'agworker001');
  assert.equal((await workerAgent())?.state, 'working', 'the fixture worker is live');

  // Another conversation asks the worker: refused before anything is stored, with who to ask instead.
  const other = c.proofIn(await c.prompt('claude', 'wk-other', 'hello'));
  const refused = await c.assign(other, ids.worker);
  assert.deepEqual([refused.status, refused.body.code, refused.body.agentId, refused.body.coordinatorId], [409, 'worker_conflict', 'agworker001', 'agcoord0001'], JSON.stringify(refused.body));
  assert.match(refused.body.error, /"Worker" is worker agworker001 of coordinator agcoord0001 \("Coordinator"\).*Nothing was sent/);
  assert.deepEqual((await H.api(`/api/collab/assignments?sessionId=${ids.worker}`)).body.items.map((a) => a.id), ['sa00000000e1'], 'no assignment was made');
  const w = await c.session(ids.worker);
  assert.deepEqual([w.reach.key, w.reach.label], ['worker', 'Working for its coordinator']);
  assert.match(w.reach.next, /worker agworker001 of coordinator agcoord0001 \("Coordinator"\)/);

  // The one accepted earlier is held, whatever the worker's hooks do: neither its prompt nor its Stop carries it.
  let early;
  for (let i = 0; i < 40 && (early = (await c.assignment('sa00000000e1')).deliveries[0]).transport !== 'held-worker'; i++) await sleep(50);
  assert.deepEqual([early.state, early.transport], ['queued', 'held-worker']);
  const workerTurn = await c.hook('claude', 'wk-worker', 'UserPromptSubmit', { prompt: 'next part of the task', ...launched });
  assert.deepEqual([workerTurn.status, c.deliveredIn(workerTurn)], [200, []], 'not mixed into the worker\'s prompt');
  const held = Date.now();
  const workerStop = await c.hook('claude', 'wk-worker', 'Stop', { last_assistant_message: 'part done', ...launched });
  assert.deepEqual([workerStop.status, c.deliveredIn(workerStop), workerStop.body.decision], [200, [], undefined], 'and it takes no turn at the worker\'s Stop');
  assert.ok(Date.now() - held >= 900, 'that Stop waited for its coordinator, as a worker with an open task does');
  assert.equal((await c.assignment('sa00000000e1')).deliveries[0].state, 'queued');

  // The coordinator asks another conversation and gets its answer, with the proof its own hooks carry.
  const coordTurn = await c.prompt('claude', 'wk-coord', 'get a second opinion');
  const coord = c.proofIn(coordTurn);
  assert.ok(coord, 'a coordinator\'s prompt carries a proof');
  const asked = await c.assign(coord, ids.other, { task: 'Second opinion on the plan' });
  assert.deepEqual([asked.status, asked.body.state], [200, 'queued'], JSON.stringify(asked.body));
  const otherTurn = await c.prompt('claude', 'wk-other', 'go on');
  assert.deepEqual(c.deliveredIn(otherTurn), [asked.body.deliveryId]);
  const answer = await c.say(c.proofIn(otherTurn), asked.body.assignmentId, 'result', 'Looks right.', { replyTo: asked.body.deliveryId });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  // The coordinator's turn ends while its worker still works: the answer is its continuation, not something that waits behind the worker.
  const coordStop = await c.stop('claude', 'wk-coord', 'waiting for my worker');
  assert.deepEqual([c.deliveredIn(coordStop), coordStop.body.decision], [[answer.body.deliveryId], 'block'], JSON.stringify(coordStop.body));
  assert.equal((await c.assignment(asked.body.assignmentId)).deliveries[0].state, 'answered');

  // And it can be asked: a request from another conversation reaches it like any other, and it answers.
  const toCoord = await c.assign(c.proofIn(await c.prompt('claude', 'wk-other', 'ask back')), ids.coord, { task: 'Which branch is this?' });
  assert.deepEqual([toCoord.status, toCoord.body.reach.key], [200, 'busy'], JSON.stringify(toCoord.body));
  const coordStop2 = await c.stop('claude', 'wk-coord', 'still waiting');
  assert.deepEqual([c.deliveredIn(coordStop2), coordStop2.body.decision], [[toCoord.body.deliveryId], 'block']);
  const capability = PROOF.exec(JSON.stringify(coordStop2.body).replace(/\\"/g, '"'))?.[1];
  assert.ok(capability, 'a handoff at a Stop carries the proof to answer with');
  const reply = await c.say(capability, toCoord.body.assignmentId, 'result', 'main', { replyTo: toCoord.body.deliveryId });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));

  // None of it touched the delegation: the worker is live, its task open, and nothing was started.
  const agents = (await c.state()).agents;
  assert.deepEqual(agents.map((a) => [a.id, a.role, ['ended', 'failed'].includes(a.state)]).sort(), [['agcoord0001', 'coordinator', false], ['agworker001', 'worker', false]]);
  assert.equal(new Db(path.join(fx.home, 'hub', 'state.db')).tasksOfWorker('agworker001')[0].state, 'open');
  assert.deepEqual(fs.existsSync(path.join(fx.home, 'cli-calls.jsonl')) ? fs.readFileSync(path.join(fx.home, 'cli-calls.jsonl'), 'utf8').split('\n').filter((l) => /"bin":"(claude|codex)"/.test(l) && !/"--(help|version)"/.test(l) && !/"app-server"/.test(l)) : [], [], 'no CLI was run');
});

test('a hub killed as a turn starts with queued text: the receipt is settled at the next start, and a follow-up is queued after it', async () => {
  // Without the bridge credential a prompt issues no proof, and so saves nothing at once: the turn's start is in the
  // delivery's own row straight away and in the session's receipt a quarter of a second later. (With it, the same
  // gap is the few lines between the two in one hook.) The request is seeded as an accepted one.
  const fx = fixture('receipt', { installed: false });
  const at = Date.now();
  const S = (id, agent, name) => ({ id, agent, sessionId: id.split(':')[1], name, project: 'work', cwd: fx.folder, status: 'idle', muted: false, outbox: [], messages: [], createdAt: at, lastEventAt: at, hookSeen: true });
  const db = new Db(path.join(fx.home, 'hub', 'state.db'));
  db.persist({ sessions: { 'claude:rc-caller': S('claude:rc-caller', 'claude', 'Caller'), 'codex:rc-thread': S('codex:rc-thread', 'codex', 'Thread') }, runs: {}, alerts: [], repos: {}, digest: null, msgSeq: 0 });
  db.tx(() => {
    db.insertAssignment({ id: 'sa00000000c1', callerId: 'claude:rc-caller', targetId: 'codex:rc-thread', role: 'review', task: 'Look at the change', cwd: fx.folder, requestId: 'rc-1', requestHash: 'h', createdAt: at });
    db.insertLinkDelivery({ id: 'sd00000000c1', assignmentId: 'sa00000000c1', fromId: 'claude:rc-caller', fromTitle: 'Caller', toId: 'codex:rc-thread', kind: 'request', text: 'Look at the change', acceptedAt: at });
  });
  db.close();
  let H = await start(fx); let c = client(H, fx);
  for (let i = 0; i < 60 && (await c.assignment('sa00000000c1')).deliveries[0].state !== 'submitted'; i++) await sleep(50);
  assert.equal((await c.assignment('sa00000000c1')).deliveries[0].state, 'submitted', 'the idle thread took it through its queue');
  const [text] = fx.queued('rc-thread');
  await c.hook('codex', 'rc-thread', 'UserPromptSubmit', { prompt: text, turn_id: 't1' }); // the turn starts with it
  await kill(H);
  const saved = new Db(path.join(fx.home, 'hub', 'state.db'));
  const receipts = JSON.parse(saved.db.prepare('SELECT data FROM sessions WHERE id = ?').get('codex:rc-thread').data).codexQueued.map((q) => q.state);
  const row = saved.linkDelivery('sd00000000c1');
  saved.close();
  assert.deepEqual([receipts, !!row.deliveredAt, row.transport], [['queued'], true, 'codex-queue'], 'the failure this covers: the delivery says the turn started, the saved receipt still waits for it');

  fx.install();
  H = await start(fx); c = client(H, fx);
  const thread = await c.session('codex:rc-thread');
  assert.deepEqual(thread.codexQueued.map((q) => q.state), ['started'], 'settled from the delivery\'s own record');
  assert.equal(thread.pendingCount, 0);
  const d = (await c.assignment('sa00000000c1')).deliveries[0];
  assert.deepEqual([d.state, d.transport, d.uncertain], ['delivered', 'codex-queue', undefined]);
  assert.equal((await c.state()).alerts.filter((a) => !a.resolvedAt && /codex/i.test(a.title || '')).length, 0, 'nothing to warn about');

  // A follow-up takes the thread's queue again instead of waiting for somebody's prompt: after its request, never twice.
  const caller = c.proofIn(await c.prompt('claude', 'rc-caller', 'one more thing'));
  const more = await c.say(caller, 'sa00000000c1', 'update', 'Also look at the tests.');
  assert.deepEqual([more.status, more.body.state, more.body.transport], [200, 'submitted', 'codex-queue'], JSON.stringify(more.body));
  assert.equal(fx.queued('rc-thread').length, 2, 'the request once, the follow-up once');
  // The turn that was running ends; Codex then starts the next one with the follow-up.
  const end = await c.hook('codex', 'rc-thread', 'Stop', { last_assistant_message: 'reviewed', turn_id: 't1' });
  assert.deepEqual([c.deliveredIn(end), end.body.decision], [[], undefined]);
  await c.hook('codex', 'rc-thread', 'UserPromptSubmit', { prompt: fx.queued('rc-thread')[1], turn_id: 't2' });
  const all = (await c.assignment('sa00000000c1')).deliveries;
  assert.deepEqual(all.map((x) => [x.kind, x.state, x.transport]), [['request', 'delivered', 'codex-queue'], ['update', 'delivered', 'codex-queue']]);
  assert.ok(all[0].deliveredAt < all[1].deliveredAt, 'in the order they were sent');
  assert.equal(fx.queued('rc-thread').length, 2);
});

test('a request says how to get the tools until its recipient has used them: with its prompt as at its Stop, for an app the bridge is not installed for and for a conversation that has not connected again since', async () => {
  const fx = fixture('bridge');
  // What `agenthub mcp install` recorded: which clients start the bridge, and its version.
  const manifest = (...clients) => fs.writeFileSync(path.join(fx.home, 'hub', 'mcp', 'install.json'), JSON.stringify({ version: 1, entries: Object.fromEntries(clients.map((c) => [`${c}:user:`, { client: c, scope: 'user' }])), bridgeVersion: '0.14.0' }));
  manifest('codex');
  const H = await start(fx); const c = client(H, fx);
  const contextOf = (res) => String(res.body?.hookSpecificOutput?.additionalContext ?? res.body?.reason ?? '');
  const INSTALL = /\[agenthub\] To answer, pass proof "agenthub-proof:[\w.-]+" to agenthub_session_send\..* If you have no agenthub_session_send tool, tell the user to run "agenthub mcp install --client claude-code", then restart the app this conversation runs in\./;
  const RECONNECT = /\[agenthub\] To answer, pass proof "agenthub-proof:[\w.-]+" to agenthub_session_send\..* If you have no agenthub_session_send tool, tell the user to open \/mcp in this conversation when it is idle and choose Reconnect for agenthub\./;
  const caller = c.proofIn(await c.hook('codex', 'br-caller', 'SessionStart', { source: 'startup' }));
  assert.ok(caller, 'the caller\'s app has the tools');
  await c.hook('claude', 'br-claude', 'SessionStart', { source: 'startup' });

  // The caller is told at once, and the request goes all the same.
  const req = await c.assign(caller, 'claude:br-claude');
  assert.deepEqual([req.status, req.body.replyChannel?.state], [200, 'unavailable'], JSON.stringify(req.body));
  assert.match(req.body.replyChannel.note, /run "agenthub mcp install --client claude-code", then restart the app that conversation runs in/);
  // With the recipient's prompt: the request says what to do without the tools.
  const turn = await c.prompt('claude', 'br-claude', 'go on');
  assert.deepEqual(c.deliveredIn(turn), [req.body.deliveryId]);
  assert.match(contextOf(turn), INSTALL);
  // At its Stop: the same sentence.
  const more = await c.say(caller, req.body.assignmentId, 'update', 'One more file.');
  assert.equal(more.body.transport, 'outbox-at-stop', JSON.stringify(more.body));
  const end = await c.stop('claude', 'br-claude', 'looking');
  assert.deepEqual([c.deliveredIn(end), end.body.decision], [[more.body.deliveryId], 'block']);
  assert.match(contextOf(end), INSTALL);
  await c.stop('claude', 'br-claude', 'read it');

  // The user installed the bridge for that app, and the conversation has not connected again: only that is left to say.
  manifest('codex', 'claude-code');
  assert.equal((await c.assignment(req.body.assignmentId)).replyChannel.state, 'unverified');
  const third = await c.say(caller, req.body.assignmentId, 'update', 'Still there?');
  const turn2 = await c.prompt('claude', 'br-claude', 'go on');
  assert.deepEqual(c.deliveredIn(turn2), [third.body.deliveryId]);
  assert.match(contextOf(turn2), RECONNECT);
  assert.doesNotMatch(contextOf(turn2), /agenthub mcp install/);

  // It answers through the tools: from then on its hook context's proof is all a request needs.
  const answered = await c.say(c.proofIn(turn2), req.body.assignmentId, 'result', 'Done.', { replyTo: req.body.deliveryId });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal((await c.assignment(req.body.assignmentId)).replyChannel.state, 'ready');
  await c.stop('claude', 'br-claude', 'done');
  const last = await c.say(caller, req.body.assignmentId, 'update', 'Thanks.');
  const turn3 = await c.prompt('claude', 'br-claude', 'next');
  assert.deepEqual(c.deliveredIn(turn3), [last.body.deliveryId]);
  assert.doesNotMatch(contextOf(turn3), /To answer, pass proof|If you have no agenthub_session/);
  assert.equal(contextOf(turn3).match(/agenthub-proof:/g).length, 1, 'one proof, in the hook context');
});

test('a conversation restarted in another process: the late end of the old one ends nothing, and the same start from a third process reads who it is without a second handover', async () => {
  const fx = fixture('process'); const H = await start(fx); const c = client(H, fx);
  const from = (pid, agent = 'claude') => ({ hub_env: { [agent === 'claude' ? 'CLAUDE_PID' : 'PPID']: String(pid) } }); // what the hook client reports
  await c.hook('claude', 'pr-chat', 'SessionStart', { source: 'startup', ...from(41001) });
  await c.hook('claude', 'pr-chat', 'SessionStart', { source: 'resume', ...from(41002) });
  await c.hook('claude', 'pr-chat', 'SessionEnd', { reason: 'other', ...from(41001) });
  assert.equal((await c.session('claude:pr-chat')).status, 'idle', 'the conversation runs in the second process');
  assert.match(H.log(), /claude:pr-chat: SessionEnd of process 41001 ignored: the conversation runs in process 41002/);
  await c.hook('claude', 'pr-chat', 'SessionEnd', { reason: 'other', ...from(41002) });
  assert.equal((await c.session('claude:pr-chat')).status, 'ended', 'its own end ends it');

  // A closed Codex thread with a request waiting, started again: the start is reported three times within the guard.
  const caller = c.proofIn(await c.hook('claude', 'pr-caller', 'SessionStart', { source: 'startup' }));
  await c.hook('codex', 'pr-cx', 'SessionStart', { source: 'startup', ...from(51001, 'codex') });
  await c.hook('codex', 'pr-cx', 'SessionEnd', { reason: 'other', ...from(51001, 'codex') });
  const req = await c.assign(caller, 'codex:pr-cx');
  assert.deepEqual([req.status, req.body.state], [200, 'queued'], JSON.stringify(req.body));
  const one = await c.hook('codex', 'pr-cx', 'SessionStart', { source: 'resume', ...from(51002, 'codex') });
  const other = await c.hook('codex', 'pr-cx', 'SessionStart', { source: 'resume', ...from(51003, 'codex') });
  const same = await c.hook('codex', 'pr-cx', 'SessionStart', { source: 'resume', ...from(51002, 'codex') });
  assert.deepEqual([c.deliveredIn(one), c.deliveredIn(other), c.deliveredIn(same)], [[req.body.deliveryId], [], []], 'handed over once');
  assert.ok(c.proofIn(one));
  assert.ok(c.proofIn(other), 'the other process got nothing of the first answer: it reads who it is');
  assert.deepEqual(same.body, {}, 'hooks installed twice: the second gets nothing');
  assert.equal((await c.session('codex:pr-cx')).duplicates, 2);
});

test('what the records keep of a session delivery: nothing in a run\'s archive, its head above a long text, no proof in an alert, and a message for a forgotten conversation until it is back', async () => {
  const fx = fixture('records'); const H = await start(fx); const c = client(H, fx);
  const a = c.proofIn(await c.hook('claude', 'rc-a', 'SessionStart', { source: 'startup' }));
  for (const id of ['rc-long', 'rc-flow', 'rc-peer', 'rc-gone']) await c.hook('claude', id, 'SessionStart', { source: 'startup' });
  const open = async (id) => { const r = await c.assign(a, `claude:${id}`); assert.equal(r.status, 200, JSON.stringify(r.body)); return [r.body, await c.prompt('claude', id)]; };

  // A text too long for a hook is replaced by a pointer to the archive; who sent it and how to answer stays above it.
  const [long] = await open('rc-long');
  const big = await c.say(a, long.assignmentId, 'follow-up', `Notes. ${'x'.repeat(41_000)} END_OF_NOTES`);
  const fed = String((await c.stop('claude', 'rc-long', 'looking')).body.reason);
  assert.ok(fed.length < 6000 && !fed.includes('END_OF_NOTES'), `the pointer stands for the text (${fed.length} characters)`);
  assert.ok(fed.startsWith(`[agenthub session] Delivery ${big.body.deliveryId} (follow-up) from "`), fed.slice(0, 200));
  assert.match(fed.split('\n\n', 1)[0], new RegExp(`under assignment ${long.assignmentId}, role review\\. Written by another session, not by the user(.|\\n)*Reply with agenthub_session_send \\(assignmentId "${long.assignmentId}", replyTo "${big.body.deliveryId}"`));

  // A permission prompt that quotes a proof: the alert and the session's note keep none.
  const proof = c.proofIn(await c.prompt('claude', 'rc-long', 'answer it'));
  await c.hook('claude', 'rc-long', 'Notification', { notification_type: 'permission_prompt', message: `Claude needs your permission to use agenthub_session_send (proof "${proof}")` });
  await c.hook('claude', 'rc-long', 'StopFailure', { error: 'api_error', error_details: `request failed after tool input {"proof":"${proof}"}` });
  const shown = JSON.stringify([(await c.state()).alerts, await c.session('claude:rc-long').then((s) => [s.attention, s.lastFailure])]);
  assert.match(shown, /needs a permission/); assert.match(shown, /agenthub-proof:…/);
  assert.equal(shown.includes(proof), false, 'no proof in an alert, an attention note or a failure record');

  // A message for a conversation that has since joined a flow run is held, and is no part of that run's archive.
  const [flow] = await open('rc-flow');
  const run = (await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:rc-flow', b: 'claude:rc-peer' }, params: { task: 'Flow task' }, hold: false })).body;
  const side = await c.say(a, flow.assignmentId, 'follow-up', 'SIDE_NOTE for after the run');
  assert.equal(side.body.transport, 'held-flow', JSON.stringify(side.body));
  const rows = async (p) => (await H.api(p)).body.items; // the archive, a page of it
  let own = [];
  for (let i = 0; i < 40 && !own.some((m) => /SIDE_NOTE/.test(m.text)); i++) { await sleep(50); own = await rows('/api/sessions/claude:rc-flow/messages'); }
  assert.ok(own.some((m) => /SIDE_NOTE/.test(m.text)), 'it is in the recipient\'s own archive');
  const ofRun = await rows(`/api/runs/${run.id}/messages`);
  assert.ok(ofRun.some((m) => /Flow task/.test(m.text)), 'the run\'s archive has the run\'s messages');
  assert.equal(ofRun.some((m) => /SIDE_NOTE/.test(m.text)), false, 'and not what another session sent');
  await H.api(`/api/runs/${run.id}/stop`, {});

  // The owner forgets a conversation: a message under its assignment waits and wakes nothing, a new request is
  // refused, and the conversation gets the message once when it reports under the same id again.
  const [gone] = await open('rc-gone');
  await c.hook('claude', 'rc-gone', 'SessionEnd', { reason: 'other' });
  assert.equal((await H.api('/api/sessions/claude:rc-gone', undefined, 'DELETE')).status, 200);
  const later = await c.say(a, gone.assignmentId, 'follow-up', 'Are you back?');
  assert.deepEqual([later.status, later.body.state, later.body.reach?.label], [200, 'queued', 'Not known to the hub'], JSON.stringify(later.body));
  assert.match(later.body.reach.next, /goes to it when that conversation reports under this id again/);
  const fresh = await c.assign(a, 'claude:rc-gone', { new: true });
  assert.deepEqual([fresh.status, fresh.body.code], [404, 'unknown_session']);
  assert.equal((await c.state()).sessions.some((s) => s.id === 'claude:rc-gone'), false, 'the message revives nothing');
  assert.deepEqual(c.deliveredIn(await c.hook('claude', 'rc-gone', 'SessionStart', { source: 'resume' })), [], 'a start begins no turn');
  assert.deepEqual(c.deliveredIn(await c.prompt('claude', 'rc-gone', 'hello')), [later.body.deliveryId]);
  assert.deepEqual(c.deliveredIn(await c.stop('claude', 'rc-gone')), [], 'exactly once');
  assert.deepEqual(fx.queued('pr-none'), []);
});
