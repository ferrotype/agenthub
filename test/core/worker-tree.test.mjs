// The tree of a session's native workers: each request attributed to one node, parents taken only
// from evidence, gaps flagged, and the root's combined total equal to the session's own `combined`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../server/core/db.mjs';
import { startHub } from '../helpers.mjs';
import { Usage } from '../../server/core/usage.mjs';
import { noteChild } from '../../server/core/native-children.mjs';
import { buildWorkerTree, SpawnLinks, ROOT, UNKNOWN, claudeWorkerMeta, codexSpawnMeta } from '../../server/core/worker-tree.mjs';

const rates = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 2 };
const ts = (s) => `2026-12-17T09:00:${String(s).padStart(2, '0')}.000Z`;
const fixture = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-tree-'));
  const db = new Db(path.join(dir, 'state.db'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, db };
};
/** Every node of a tree, depth first. */
const nodes = (n) => [n, ...n.children.flatMap(nodes)];
const find = (tree, pred) => nodes(tree.root).find(pred);
const close = (a, b) => Math.abs((a ?? 0) - (b ?? 0)) < 1e-12;
/** The tree's arithmetic: every node's combined = its direct + its children's combined; all directs add up to the root's combined. */
function assertConsistent(tree) {
  for (const n of nodes(tree.root)) {
    const sum = n.children.reduce((t, k) => t + k.combined.total, n.direct.total);
    assert.equal(n.combined.total, sum, `${n.id}: combined = direct + children`);
    assert.ok(close(n.combined.pricedCost, n.children.reduce((t, k) => t + k.combined.pricedCost, n.direct.pricedCost)), `${n.id}: cost adds up`);
    assert.equal(n.combined.events, n.children.reduce((t, k) => t + k.combined.events, n.direct.events), `${n.id}: each request once`);
  }
  const all = nodes(tree.root);
  assert.equal(all.reduce((t, n) => t + n.direct.total, 0), tree.root.combined.total, 'the direct figures add up to the root total');
}

// ------------------------------------------------------------------ the tree itself (pure)

const row = (key, output, extra = {}) => ({ key, ts: 1000, model: 'm', input: 10, cacheRead: 0, cacheWrite: 0, output, reasoning: 0, cost: (10 + output * 2) / 1e6, ...extra });
const totalsOf = (db) => { const u = new Usage({ db, sessions: {}, runs: {} }, { rates: () => rates }); return (rows) => u.totals(rows); };
const tree = (db, nodesIn, rootRows = []) => buildWorkerTree({ root: { provider: 'claude', coverage: 'complete' }, nodes: nodesIn, rootRows, totals: totalsOf(db) });

test('each request is counted once: a session request repeated by a worker stays the session\'s, a shared worker request goes to its final copy', t => {
  const { db } = fixture(t);
  const out = tree(db, [
    { id: 'a', kind: 'worker', parent: ROOT, coverage: 'complete', rows: [row('p1', 5), row('s1', 1), row('a1', 3)] },
    { id: 'b', kind: 'worker', parent: 'a', coverage: 'complete', rows: [row('s1', 4), row('b1', 2)] },
  ], [row('p1', 5)]);
  const a = find(out, (n) => n.id === 'a'); const b = find(out, (n) => n.id === 'b');
  assert.deepEqual([out.root.direct.total, a.direct.total, b.direct.total], [15, 13, 14 + 12], 's1 is b\'s: its copy is the larger (final) sample');
  assert.deepEqual([a.repeatedOfSession, a.repeated, b.repeated], [1, 1, 0]);
  assert.deepEqual([out.root.combined.total, out.root.combined.events, a.combined.total], [15 + 13 + 26, 4, 13 + 26]);
  assertConsistent(out);
});

test('grandchildren nest under their parent whatever order they arrive in; an unknown parent waits under Parent unknown without changing the total', t => {
  const { db } = fixture(t);
  const grandchild = { id: 'c', kind: 'worker', parent: 'b', coverage: 'complete', rows: [row('c1', 7)], startedAt: 3 };
  const child = { id: 'b', kind: 'worker', parent: 'a', coverage: 'complete', rows: [row('b1', 2)], startedAt: 2 };
  const first = { id: 'a', kind: 'worker', parent: ROOT, coverage: 'complete', rows: [row('a1', 1)], startedAt: 1 };
  const early = tree(db, [grandchild, child]); // the first-level worker is not known yet
  const unknown = early.root.children.find((n) => n.id === UNKNOWN);
  assert.equal(unknown.label, 'Parent unknown');
  assert.deepEqual(unknown.children.map((n) => n.id), ['b']);
  assert.deepEqual(unknown.children[0].children.map((n) => n.id), ['c'], 'what is known still nests');
  assert.equal(unknown.children[0].flags[0].code, 'parent-missing');
  const late = tree(db, [grandchild, child, first]);
  assert.deepEqual(late.root.children.map((n) => n.id), ['a']);
  assert.deepEqual([late.root.children[0].children[0].id, late.root.children[0].children[0].children[0].id], ['b', 'c']);
  assert.equal(late.root.combined.total, early.root.combined.total + 11, 'only the newly found worker\'s own requests are added');
  assert.deepEqual([late.root.children[0].workers, late.workers], [2, 3]);
  assertConsistent(early); assertConsistent(late);
});

test('a parent link that closes a loop is cut, flagged, and still counted once', t => {
  const { db } = fixture(t);
  const out = tree(db, [
    { id: 'a', kind: 'worker', parent: 'b', coverage: 'complete', rows: [row('a1', 1)] },
    { id: 'b', kind: 'worker', parent: 'a', coverage: 'complete', rows: [row('b1', 2)] },
    { id: 'self', kind: 'worker', parent: 'self', coverage: 'complete', rows: [row('x1', 3)] },
  ]);
  const unknown = out.root.children.find((n) => n.id === UNKNOWN);
  assert.ok(nodes(out.root).filter((n) => n.flags.some((f) => f.code === 'cycle')).length === 1, 'one cut breaks the a/b loop');
  assert.ok(unknown.children.some((n) => n.id === 'self'));
  assert.equal(out.root.combined.events, 3);
  assertConsistent(out);
});

test('missing evidence is visible: a hook-only worker leaves its parent partial, a workflow short of workers is partial', t => {
  const { db } = fixture(t);
  const out = tree(db, [
    { id: 'wf', kind: 'workflow', parent: ROOT, rows: [], groupPartial: true, flags: [{ code: 'workflow-missing', warn: true, text: 'x' }] },
    { id: 'w1', kind: 'worker', parent: 'wf', coverage: 'complete', rows: [row('w1', 1)] },
    { id: 'a', kind: 'worker', parent: ROOT, coverage: 'complete', rows: [row('a1', 1)] },
    { id: 'ghost', kind: 'worker', parent: 'a', coverage: 'unavailable', rows: [], flags: [{ code: 'no-transcript', warn: true, text: 'x' }] },
  ]);
  const a = find(out, (n) => n.id === 'a'); const wf = find(out, (n) => n.id === 'wf');
  assert.deepEqual([a.direct.coverage, a.combined.coverage, wf.combined.coverage, out.root.combined.coverage], ['complete', 'partial', 'partial', 'partial']);
  assert.equal(find(out, (n) => n.id === 'ghost').direct.coverage, 'unavailable');
  assert.deepEqual(out.gaps.map((g) => g.code).sort(), ['no-transcript', 'workflow-missing']);
  assert.equal(out.workers, 3, 'a workflow run is a group, not a worker');
  assertConsistent(out);
});

// ------------------------------------------------------------------ Claude: files, metadata, workflows

const claudeLine = (sid, id, output, s, extra = {}) => JSON.stringify({ type: 'assistant', sessionId: sid, timestamp: ts(s), message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: output } }, ...extra }) + '\n';
const spawnResult = (sid, agentId, toolUseId, s) => JSON.stringify({ type: 'user', sessionId: sid, timestamp: ts(s), toolUseResult: { agentId, status: 'completed', prompt: 'SECRET PROMPT', description: 'SECRET' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'SECRET RESULT' }] } }) + '\n';

function claudeSession(dir) {
  const sid = 'cccc1111-2222-4333-8444-555566667777';
  const project = path.join(dir, 'projects', '-w'); const sub = path.join(project, sid, 'subagents');
  const main = path.join(project, `${sid}.jsonl`);
  fs.mkdirSync(path.join(sub, 'workflows', 'wf_1'), { recursive: true });
  fs.mkdirSync(path.join(project, sid, 'workflows'), { recursive: true });
  const side = { isSidechain: true };
  fs.writeFileSync(main, claudeLine(sid, 'p1', 5, 1) + spawnResult(sid, 'a1', 'toolu_1', 2) + claudeLine(sid, 'p2', 1, 9));
  const meta = (id, m, rel = '') => fs.writeFileSync(path.join(sub, rel, `agent-${id}.meta.json`), JSON.stringify(m));
  // a1: first level, confirmed by the session's Agent call. It repeats the session's p1 and spawns a2.
  fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), claudeLine(sid, 'p1', 5, 1, side) + claudeLine(sid, 'a1-1', 3, 3, side) + spawnResult(sid, 'a2', 'toolu_2', 4));
  meta('a1', { agentType: 'Explore', description: 'Audit layout', spawnDepth: 1, toolUseId: 'toolu_1', model: 'opus' });
  // a2: a grandchild, named by its own metadata and confirmed in a1's transcript. It shares s1 with the workflow worker w1.
  fs.writeFileSync(path.join(sub, 'agent-a2.jsonl'), claudeLine(sid, 'a2-1', 4, 5, side) + claudeLine(sid, 's1', 6, 6, side));
  meta('a2', { agentType: 'general-purpose', description: 'Mobile checks', spawnDepth: 2, parentAgentId: 'a1', toolUseId: 'toolu_2', finished: true });
  // a3 names a parent no file carries; a4 has no metadata and no Agent call naming it.
  fs.writeFileSync(path.join(sub, 'agent-a3.jsonl'), claudeLine(sid, 'a3-1', 2, 6, side));
  meta('a3', { agentType: 'Explore', description: 'Orphan', spawnDepth: 2, parentAgentId: 'zz9', toolUseId: 'toolu_9' });
  fs.writeFileSync(path.join(sub, 'agent-a4.jsonl'), claudeLine(sid, 'a4-1', 1, 7, side));
  // Two workflow workers; the run's record names three.
  fs.writeFileSync(path.join(sub, 'workflows', 'wf_1', 'agent-w1.jsonl'), claudeLine(sid, 's1', 2, 6, side) + claudeLine(sid, 'w1-1', 1, 7, side));
  meta('w1', { agentType: 'workflow-subagent', spawnDepth: 1 }, 'workflows/wf_1');
  fs.writeFileSync(path.join(sub, 'workflows', 'wf_1', 'agent-w2.jsonl'), claudeLine(sid, 'w2-1', 2, 8, side));
  fs.writeFileSync(path.join(project, sid, 'workflows', 'wf_1.json'), JSON.stringify({ runId: 'wf_1', workflowName: 'Site audit', status: 'completed', startTime: Date.parse(ts(5)), durationMs: 4000, agentCount: 3, defaultModel: 'claude-sonnet-5-5', script: 'SECRET SCRIPT', result: { secret: 'SECRET' } }));
  const s = { id: `claude:${sid}`, agent: 'claude', sessionId: sid, transcriptPath: main, status: 'working', children: { ghost: { id: 'ghost', status: 'running', agentType: 'Plan', startedAt: Date.parse(ts(8)), lastEventAt: Date.parse(ts(8)) } } };
  return { sid, s, main, sub, project };
}

test('Claude: metadata, confirmed Agent calls and workflow folders build the tree; its total is the session\'s combined total', t => {
  const { dir, db } = fixture(t);
  const { s, sub } = claudeSession(dir);
  const u = new Usage({ db, sessions: { [s.id]: s }, runs: {} }, { rates: () => rates });
  u.collect(s); u.collectChildren(s);
  const usage = u.session(s.id);
  const out = u.workerTree(s.id);
  assertConsistent(out);
  assert.equal(out.root.direct.total, usage.total);
  assert.deepEqual([out.root.combined.total, out.root.combined.events], [usage.combined.total, usage.combined.events]);
  assert.ok(close(out.root.combined.estimatedCost, usage.combined.estimatedCost));
  assert.equal(out.workers, 7);

  const a1 = find(out, (n) => n.nativeId === 'a1');
  assert.deepEqual([a1.label, a1.agentType, a1.parentVia, a1.repeatedOfSession, a1.model], ['Audit layout', 'Explore', 'worker metadata, confirmed by the spawning transcript', 1, 'claude-opus-5-5']);
  assert.deepEqual(a1.children.map((n) => n.nativeId), ['a2']);
  const a2 = a1.children[0];
  assert.deepEqual([a2.state, a2.parentVia, a2.direct.total], ['finished', 'worker metadata, confirmed by the spawning transcript', 14 + 16], 's1 is a2\'s: its copy is the final one');
  assert.equal(a1.combined.total, a1.direct.total + a2.combined.total);

  const wf = find(out, (n) => n.kind === 'workflow');
  assert.deepEqual([wf.label, wf.state, wf.workflow, wf.combined.coverage], ['Site audit', 'finished', { agentCount: 3, found: 2, record: 'read' }, 'partial']);
  assert.deepEqual(wf.children.map((n) => [n.nativeId, n.repeated]), [['w1', 1], ['w2', 0]]);
  assert.equal(wf.direct.events, 0, 'a group has no requests of its own');

  const unknown = out.root.children.find((n) => n.id === UNKNOWN);
  assert.deepEqual(unknown.children.map((n) => [n.nativeId, n.flags.map((f) => f.code).join()]).sort(), [['a3', 'parent-missing'], ['a4', 'parent-unknown'], ['ghost', 'no-transcript,parent-unknown']]);
  assert.equal(out.root.combined.coverage, 'partial');

  const text = JSON.stringify(out);
  assert.ok(!text.includes('SECRET'), 'no prompt, tool result or workflow script');
  assert.ok(!text.includes(dir), 'no file paths');
  assert.ok(fs.existsSync(path.join(sub, 'agent-a1.jsonl')));
});

test('Claude: a removed worker file keeps its recorded usage and says so; a late or repeated hook changes no total', t => {
  const { dir, db } = fixture(t);
  const { s, sub } = claudeSession(dir);
  const u = new Usage({ db, sessions: { [s.id]: s }, runs: {} }, { rates: () => rates });
  u.collect(s); u.collectChildren(s);
  const before = u.workerTree(s.id);
  fs.rmSync(path.join(sub, 'agent-a4.jsonl'));
  u.childSeen(s.id); u.collectChildren(s);
  const after = u.workerTree(s.id);
  const a4 = find(after, (n) => n.nativeId === 'a4');
  assert.ok(a4.flags.some((f) => f.code === 'transcript-gone'));
  assert.equal(a4.direct.total, 11);
  assert.equal(after.root.combined.total, before.root.combined.total);
  // Stop before Start, then both again: the worker stays stopped and nothing is counted twice.
  const at = Date.parse(ts(10));
  noteChild(s, { id: 'a4', lifecycle: 'stop' }, { hook_event_name: 'SubagentStop' }, at);
  noteChild(s, { id: 'a4', lifecycle: 'start' }, { hook_event_name: 'SubagentStart', agent_type: 'Explore' }, at + 1);
  noteChild(s, { id: 'a4', lifecycle: 'stop' }, { hook_event_name: 'SubagentStop' }, at + 2);
  noteChild(s, { id: 'a4', lifecycle: 'start' }, { hook_event_name: 'SubagentStart' }, at + 3);
  u.childSeen(s.id);
  const hooked = u.workerTree(s.id);
  assert.deepEqual([find(hooked, (n) => n.nativeId === 'a4').state, find(hooked, (n) => n.nativeId === 'a4').agentType], ['finished', 'Explore']);
  assert.deepEqual([hooked.root.combined.total, hooked.root.combined.events, hooked.workers], [before.root.combined.total, before.root.combined.events, before.workers]);
  assertConsistent(hooked);
});

test('Claude: spawn links are read incrementally within a byte budget and resume where they stopped', t => {
  const { dir } = fixture(t);
  const file = path.join(dir, 'main.jsonl');
  const filler = JSON.stringify({ type: 'assistant', pad: 'x'.repeat(200) }) + '\n';
  fs.writeFileSync(file, filler.repeat(10) + spawnResult('s', 'late1', 'toolu_late', 1));
  const links = new SpawnLinks({ chunk: 1024 });
  const budget = { left: 1024 };
  let r = links.read(file, budget);
  assert.deepEqual([r.done, r.byAgent.has('late1'), budget.left], [false, false, 0]);
  r = links.read(file, { left: 1 << 20 });
  assert.deepEqual([r.done, r.byAgent.get('late1').toolUseId, r.byToolUse.get('toolu_late')], [true, 'toolu_late', 'late1']);
  assert.equal(links.read(path.join(dir, 'missing.jsonl'), { left: 100 }), null);
  // Metadata readers take only what they need, and never a link.
  fs.writeFileSync(path.join(dir, 'agent-q.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'd'.repeat(500), toolUseId: '../x', spawnDepth: 1 }));
  const m = claudeWorkerMeta(path.join(dir, 'agent-q.jsonl'));
  assert.deepEqual([m.label.length, m.toolUseId, m.depth], [80, null, 1]);
  fs.symlinkSync(path.join(dir, 'agent-q.meta.json'), path.join(dir, 'agent-r.meta.json'));
  assert.equal(claudeWorkerMeta(path.join(dir, 'agent-r.jsonl')), null);
});

// ------------------------------------------------------------------ Codex: rollout headers, discovery, hooks

const A = '01a28008-3f2d-7da1-95a9-6be869a2245f'; // root thread
const B = '01a28008-4018-7fd1-8434-b8c3de5df61a'; // child
const C = '01a28008-4018-7fd1-8434-b8c3de5df61c'; // grandchild
const E = '01a28008-4018-7fd1-8434-b8c3de5df61e'; // names a parent thread that is not known
const X = '01a28008-4018-7fd1-8434-b8c3de5df6ff';
const line = (type, payload, s = 0) => JSON.stringify({ timestamp: ts(s), type, payload }) + '\n';
const tokens = (input, output) => ({ input_tokens: input, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });
const header = (id, parent, nickname) => line('session_meta', { id, session_id: A, parent_thread_id: parent, thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_path: `/root/${nickname}`, agent_nickname: nickname, agent_role: 'worker' } } }, timestamp: ts(1) });
const record = (thread, response, usage, s) => line('token_usage_record', { thread_id: thread, session_id: A, turn_id: 't', response_id: response, model: 'gpt-6.2-sol', usage, thread_token_usage: usage }, s);

test('Codex: rollout headers nest grandchildren, a hook names a worker without a file, an unknown parent thread is flagged', t => {
  const { dir, db } = fixture(t);
  const file = (n) => path.join(dir, `${n}.jsonl`);
  fs.writeFileSync(file('a'), line('session_meta', { id: A, session_id: A, thread_source: 'user' }) + record(A, 'r-a', tokens(1000, 10), 2));
  fs.writeFileSync(file('b'), header(B, A, 'Layout') + line('session_meta', { id: A, session_id: A }) + record(A, 'r-a', tokens(1000, 10), 2) + record(B, 'r-b', tokens(500, 5), 3));
  fs.writeFileSync(file('c'), header(C, B, 'Mobile') + record(C, 'r-c', tokens(300, 3), 4));
  fs.writeFileSync(file('e'), header(E, X, 'Stray') + record(E, 'r-e', tokens(200, 2), 5));
  const root = { id: `codex:${A}`, agent: 'codex', sessionId: A, transcriptPath: file('a'), status: 'idle',
    children: { [E]: { id: E, transcriptPath: file('e'), status: 'stopped' }, ghost1: { id: 'ghost1', status: 'running', agentType: 'reviewer' } } };
  const helper = (id, parent, f) => ({ id: `codex:${id}`, agent: 'codex', sessionId: id, transcriptPath: f, helper: true, helperKind: 'thread_spawn sub-agent', parentThreadId: parent, status: 'idle', model: 'gpt-6.2-sol' });
  const sessions = { [root.id]: root, [`codex:${B}`]: helper(B, A, file('b')), [`codex:${C}`]: helper(C, B, file('c')) };
  const u = new Usage({ db, sessions, runs: {} }, { rates: () => rates });
  u.collect(root); u.collectChildren(root);
  const usage = u.session(root.id);
  const out = u.workerTree(root.id);
  assertConsistent(out);
  assert.deepEqual([out.root.direct.total, out.root.combined.total], [usage.total, usage.combined.total]);
  const b = out.root.children.find((n) => n.nativeId === B);
  assert.deepEqual([b.label, b.agentType, b.parentVia, b.state, b.direct.total], ['Layout', 'worker', 'rollout header', 'idle', 505], 'the inherited parent request is not b\'s');
  assert.deepEqual([b.children[0].nativeId, b.children[0].label, b.combined.total], [C, 'Mobile', 505 + 303]);
  const unknown = out.root.children.find((n) => n.id === UNKNOWN);
  assert.deepEqual(unknown.children.map((n) => [n.nativeId, n.flags.map((f) => f.code).join()]).sort(), [[E, 'parent-missing'], ['ghost1', 'no-transcript,parent-unknown']]);
  assert.equal(find(out, (n) => n.nativeId === E).direct.total, 202, 'counted in the session, under no worker');
  assert.deepEqual(codexSpawnMeta(file('c')), { id: C, root: A, parentId: B, spawned: true, depth: 1, nickname: 'Mobile', role: 'worker', path: '/root/Mobile', startedAt: Date.parse(ts(1)) });
  assert.equal(u.workerTree(`codex:${B}`), null, 'a worker is not a tree root of its own');
});

test('GET /api/sessions/:id/usage/workers answers the tree from the hub, read only', { timeout: 30000 }, async t => {
  const { dir } = fixture(t);
  const H = await startHub({ home: path.join(dir, 'hub-home') });
  t.after(() => H.stop());
  const parentFile = path.join(dir, 'parent.jsonl'); const childFile = path.join(dir, 'child.jsonl');
  fs.writeFileSync(parentFile, line('session_meta', { id: A, session_id: A, thread_source: 'user' }) + record(A, 'r-a', tokens(1000, 10), 2));
  fs.writeFileSync(childFile, header(B, A, 'Layout') + record(B, 'r-b', tokens(500, 5), 3));
  await H.hook('codex', A, 'SessionStart', { transcript_path: parentFile, model: 'gpt-6.2-sol' });
  await H.hook('codex', A, 'SubagentStart', { agent_id: B, agent_type: 'worker', transcript_path: childFile, model: 'gpt-6.2-sol', turn_id: 'tc' });
  const usage = (await H.api(`/api/sessions/codex:${A}/usage`)).body;
  const res = await H.api(`/api/sessions/codex:${A}/usage/workers`);
  assert.equal(res.status, 200);
  assert.deepEqual([res.body.root.direct.total, res.body.root.combined.total, usage.combined.total], [1010, 1515, 1515]);
  assert.deepEqual(res.body.root.children.map((n) => [n.nativeId, n.label, n.state, n.parentVia]), [[B, 'Layout', 'running', 'rollout header']]);
  assert.equal(res.body.scope, 'session-tree');
  assert.equal((await H.api('/api/sessions/codex:nope/usage/workers')).status, 404);
  assert.equal(fs.readFileSync(childFile, 'utf8').split('\n').length, 3, 'the transcripts are untouched');
});

test('a later worker copy corrects combined usage without adding requests or changing direct usage', t => {
  const { dir, db } = fixture(t);
  const sessionId = 'copies', id = 'claude:copies';
  const file = path.join(dir, sessionId + '.jsonl');
  const sub = path.join(dir, sessionId, 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const side = { isSidechain: true };
  fs.writeFileSync(file, claudeLine(sessionId, 'shared', 1, 1));
  fs.writeFileSync(path.join(sub, 'agent-w1.jsonl'), claudeLine(sessionId, 'shared', 91, 2, side) + claudeLine(sessionId, 'worker-only', 5, 3, side));
  fs.writeFileSync(path.join(sub, 'agent-w1.meta.json'), JSON.stringify({ spawnDepth: 2, agentType: 'Explore' }));
  const s = { id, sessionId, agent: 'claude', transcriptPath: file };
  const usage = new Usage({ db, sessions: { [id]: s }, runs: {} }, { rates: () => rates });
  usage.collect(s); usage.collectChildren(s);
  const u = usage.session(id);
  assert.deepEqual([u.total, u.children.total, u.combined.total, u.combined.events], [11, 15, 116, 2]);
  assert.deepEqual([u.reconciliation.requests, u.reconciliation.total, u.reconciliation.events], [1, 90, 0]);
  assert.ok(close(u.reconciliation.estimatedCost, 180 / 1e6));
  const tree = usage.workerTree(id);
  assertConsistent(tree);
  assert.equal(tree.workers, 1);
  assert.equal(tree.root.combined.total, 116);
  assert.equal(tree.root.children.find(n => n.kind === 'unknown-parent').children[0].nativeId, 'w1');
});
