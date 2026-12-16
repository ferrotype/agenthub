// Usage of native children (Codex spawned threads, Claude subagents and workflow workers): each
// request is counted once, under the thread that made it, with direct, children and combined scopes.
// Rollout shapes follow Codex 0.178 (token_usage_record, child header then the inherited parent header).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Db } from '../../server/core/db.mjs';
import { Usage, usageEvent, estimateCost, legacyCoverage, replayLegacyKeys } from '../../server/core/usage.mjs';
import { catalogUsageRates } from '../../server/core/usage-prices.mjs';

const A = '01a28008-3f2d-7da1-95a9-6be869a2245f'; // parent (root) thread
const B = '01a28008-4018-7fd1-8434-b8c3de5df61a'; // spawned child thread
const ts = (s) => `2026-12-16T18:05:${String(s).padStart(2, '0')}.000Z`;
const line = (type, payload, s = 0) => JSON.stringify({ timestamp: ts(s), type, payload }) + '\n';
const tokens = (input, cached = 0, output = 0, write = 0) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: write, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });
const add = (a, b) => Object.fromEntries(Object.keys(a).map(k => [k, a[k] + b[k]]));
const parentMeta = () => line('session_meta', { id: A, session_id: A, cwd: '/w', source: 'exec', thread_source: 'user' });
const childMeta = () => line('session_meta', { id: B, session_id: A, parent_thread_id: A, forked_from_id: A, thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: A, depth: 1, agent_path: '/root/worker_one' } } } });
const context = (model, turn, s) => line('turn_context', { model, turn_id: turn }, s);
const record = (thread, response, usage, total, model, s) => line('token_usage_record', { thread_id: thread, session_id: A, turn_id: 't', response_id: response, model, usage, turn_token_usage: total, thread_token_usage: total }, s);
const count = (total, last, s) => line('event_msg', { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } }, s);
const sha = (x) => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const rates = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 2 };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-child-usage-'));
  const db = new Db(path.join(dir, 'state.db'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, db };
}
const events = (agent, text, state) => text.trim().split('\n').map(l => usageEvent(agent, JSON.parse(l), state)).filter(Boolean);

test('Codex request records are counted once, by the thread that made them, ahead of cumulative counts', () => {
  const r1 = tokens(1000, 100, 10), r2 = tokens(2000, 100, 20);
  // Current rollouts: each record precedes its running count.
  let state = { nativeId: A };
  const own = events('codex', parentMeta() + context('gpt-6.2-sol', 't', 1) + record(A, 'resp_1', r1, r1, 'gpt-6.2-sol', 2) + count(r1, r1, 2) + record(A, 'resp_2', r2, add(r1, r2), 'gpt-6.2-sol', 3) + count(add(r1, r2), r2, 3), state);
  assert.deepEqual(own.map(e => e.key), ['codex-response:resp_1', 'codex-response:resp_2']);
  assert.deepEqual([own[0].input, own[0].cacheRead, own[0].output, own[0].model], [900, 100, 10, 'gpt-6.2-sol']);
  assert.deepEqual(own[1].requestUsage, r2, 'a record is a single request: exact context tier');
  assert.ok(!state.partial);
  // A rollout begun by an older client: cumulative counts first, then records. Nothing is counted twice.
  state = { nativeId: A };
  const mixed = events('codex', parentMeta() + count(r1, r1, 1) + record(A, 'resp_2', r2, add(r1, r2), 'gpt-6.2-sol', 2) + count(add(r1, r2), r2, 2), state);
  assert.equal(mixed.reduce((n, e) => n + e.input + e.cacheRead + e.output, 0), 3030);
  // A record written after its own count is already included in the cumulative baseline.
  state = { nativeId: A };
  const late = events('codex', parentMeta() + count(r1, r1, 1) + record(A, 'resp_1', r1, r1, 'gpt-6.2-sol', 1), state);
  assert.equal(late.length, 1);
  // Running totals are not compared with records: they drift and reset independently.
  state = { nativeId: A };
  assert.equal(events('codex', parentMeta() + record(A, 'resp_1', r1, r1, 'm', 1) + count(add(r1, r2), r2, 2), state).length, 1);
  assert.ok(!state.partial);
});

test('a child rollout counts only its own records, not the parent history it repeats', () => {
  const p = tokens(1000, 100, 10), c = tokens(3000, 100, 30);
  const child = childMeta() + parentMeta() + context('gpt-6.2-sol', 'tp', 1) + record(A, 'resp_1', p, p, 'gpt-6.2-sol', 1) + count(p, p, 1)
    + context('gpt-6.3-astra', 'tc', 2) + record(B, 'resp_3', c, c, 'gpt-6.3-astra', 3) + count(c, c, 3);
  const state = { nativeId: B };
  const own = events('codex', child, state);
  assert.deepEqual(own.map(e => [e.key, e.model, e.input + e.cacheRead + e.output]), [['codex-response:resp_3', 'gpt-6.3-astra', 3030]]);
  assert.ok(state.ownRecords && !state.partial, 'the inherited counts are covered by records: coverage stays complete');
  // The same file read as the parent never yields the child's request (its own resp_1 is in its own file).
  assert.deepEqual(events('codex', child, { nativeId: A }).map(e => e.key), ['codex-response:resp_1']);
});

test('Codex cache writes and long-context requests are priced from the request itself', () => {
  const tiered = { ...rates, tiers: [{ inputTokensAbove: 272_000, input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 3 }] };
  const write = usageEvent('codex', JSON.parse(record(A, 'w', tokens(1000, 200, 10, 300), tokens(1000, 200, 10, 300), 'm', 1)), { nativeId: A });
  assert.deepEqual([write.input, write.cacheRead, write.cacheWrite, write.output], [500, 200, 300, 10]);
  assert.ok(Math.abs(estimateCost(write, rates) - (500 * 1 + 200 * 0.1 + 300 * 1.25 + 10 * 2) / 1e6) < 1e-15);
  const long = usageEvent('codex', JSON.parse(record(A, 'l', tokens(300_000, 100_000, 1000), tokens(300_000, 100_000, 1000), 'm', 1)), { nativeId: A });
  assert.ok(Math.abs(estimateCost(long, tiered) - (200_000 * 2 + 100_000 * 0.2 + 1000 * 3) / 1e6) < 1e-12, 'above the threshold: the request tier');
  // A legacy cumulative delta above the threshold still cannot tell which requests crossed it.
  assert.equal(estimateCost({ ...long, requestUsage: null }, tiered), null);
});

/** The state a hub before this fix left: the parent's cursor on the child's rollout, and the rows that reader charged to the parent. */
function polluteParent(db, file, rows) {
  const stat = fs.statSync(file);
  const head = fs.readFileSync(file).subarray(0, Math.min(512, stat.size));
  db.db.prepare('INSERT INTO usage_cursors VALUES (?,?,?)').run(`codex:${A}`, file, JSON.stringify({ pos: stat.size, size: stat.size, ino: String(stat.ino), headLen: head.length, headHash: sha(head.toString('base64')), updatedAt: 1, partial: true, nativeId: A }));
  const insert = db.db.prepare('INSERT INTO usage_events (session_id,event_key,ts,model,run_id,role,data) VALUES (?,?,?,?,?,?,?)');
  for (const r of rows) insert.run(`codex:${A}`, r.key, Date.parse(r.ts), r.model, null, null, JSON.stringify({ ...r, ts: Date.parse(r.ts), source: 'codex transcript', cost: null }));
}

test('rows a parent read from a native child rollout are reconciled on read and counted once in the tree', t => {
  const { dir, db } = fixture(t);
  const parentFile = path.join(dir, 'parent.jsonl'), childFile = path.join(dir, 'child.jsonl');
  const p = tokens(1000, 100, 10), c1 = tokens(100, 0, 10), c2 = tokens(300, 0, 30);
  fs.writeFileSync(parentFile, parentMeta() + context('gpt-6.2-sol', 'tp', 1) + record(A, 'resp_1', p, p, 'gpt-6.2-sol', 1) + count(p, p, 1));
  // The audited child shape: its header, the inherited parent header, then the child's own turn.
  fs.writeFileSync(childFile, childMeta() + parentMeta() + context('gpt-6.3-astra', 'tc', 2)
    + record(B, 'resp_2', c1, c1, 'gpt-6.3-astra', 3) + count(c1, c1, 3) + record(B, 'resp_3', tokens(200, 0, 20), c2, 'gpt-6.3-astra', 4) + count(c2, tokens(200, 0, 20), 4));
  // The pre-fix reader: after the inherited header, a fork; the first sample is the baseline, the second a 220-token delta.
  // Its event key was sha256([timestamp, turn, total]); computed here independently of the reader.
  polluteParent(db, childFile, [{ key: sha([ts(4), 'tc', c2]), ts: ts(4), model: 'gpt-6.3-astra', input: 200, cacheRead: 0, cacheWrite: 0, output: 20, reasoning: 0 }]);
  const parent = { id: `codex:${A}`, agent: 'codex', sessionId: A, transcriptPath: parentFile, children: { [B]: { id: B, transcriptPath: childFile, status: 'stopped' } } };
  const u = new Usage({ db, sessions: { [parent.id]: parent }, runs: {} }, { rates: () => rates });
  assert.deepEqual([...replayLegacyKeys('codex', childFile, A, JSON.parse(db.db.prepare('SELECT data FROM usage_cursors').get().data)).keys], [sha([ts(4), 'tc', c2])], 'the replay reproduces the recorded key');
  u.collect(parent); u.collectChildren(parent);
  const s = u.session(parent.id);
  assert.equal(s.total, 1010, 'direct: the parent\'s own request only');
  assert.deepEqual([s.attribution.foreignFiles, s.attribution.reconciledEvents, s.attribution.unreconciledFiles], [1, 1, 0]);
  assert.equal(s.coverage, 'complete');
  assert.deepEqual([s.children.total, s.children.workers, s.children.coverage, s.children.scope], [330, 1, 'complete', 'native-children'], 'children: exact records, the polluted delta not added again');
  assert.deepEqual([s.combined.total, s.combined.events, s.combined.scope], [1340, 3, 'session-tree']);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM usage_events WHERE session_id = ?').get(parent.id).n, 2, 'read only: the archived row is kept');
});

test('legacy child rows without request records move to the children scope; an unreplayable file stays partial', t => {
  const { dir, db } = fixture(t);
  const parentFile = path.join(dir, 'parent.jsonl'), childFile = path.join(dir, 'child.jsonl');
  const p = tokens(1000, 100, 10), c1 = tokens(100, 0, 10), c2 = tokens(300, 0, 30);
  fs.writeFileSync(parentFile, parentMeta() + context('gpt-6.2-sol', 'tp', 1) + count(p, p, 1));
  fs.writeFileSync(childFile, childMeta() + parentMeta() + context('gpt-6.3-astra', 'tc', 2) + count(c1, c1, 3) + count(c2, tokens(200, 0, 20), 4));
  polluteParent(db, childFile, [{ key: sha([ts(4), 'tc', c2]), ts: ts(4), model: 'gpt-6.3-astra', input: 200, cacheRead: 0, cacheWrite: 0, output: 20, reasoning: 0 }]);
  const parent = { id: `codex:${A}`, agent: 'codex', sessionId: A, transcriptPath: parentFile };
  let u = new Usage({ db, sessions: { [parent.id]: parent }, runs: {} }, { rates: () => rates });
  u.collect(parent);
  let s = u.session(parent.id);
  u.collectChildren(parent); // the legacy file is found from the parent's own cursor, without hooks or discovery
  s = u.session(parent.id);
  assert.equal(s.total, 1010);
  assert.equal(s.children.total, 220, 'the only copy of those requests is the reconciled row');
  assert.equal(s.children.coverage, 'partial', 'the first sample after the fork was never counted');
  assert.equal(s.combined.total, 1230);
  // The child file changed since it was read: its rows cannot be identified. Disclose, do not guess or double count.
  fs.writeFileSync(childFile, childMeta().replace(B, B.replace(/.$/, 'b')) + parentMeta());
  u = new Usage({ db, sessions: { [parent.id]: parent }, runs: {} }, { rates: () => rates });
  s = u.session(parent.id);
  assert.equal(s.total, 1230, 'unidentified rows stay where they were recorded');
  assert.deepEqual([s.coverage, s.attribution.unreconciledFiles], ['partial', 1]);
  assert.equal(s.combined.coverage, 'partial');
});

test('Claude subagent and workflow sidechains are children, never direct usage', t => {
  const { dir, db } = fixture(t);
  const sid = 'aaaa1111-2222-4333-8444-555566667777';
  const project = path.join(dir, 'projects', '-w');
  const main = path.join(project, `${sid}.jsonl`);
  const message = (id, output, extra = {}) => JSON.stringify({ type: 'assistant', sessionId: sid, timestamp: ts(1), message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: output } }, ...extra }) + '\n';
  fs.mkdirSync(path.join(project, sid, 'subagents', 'workflows', 'wf1'), { recursive: true });
  fs.writeFileSync(main, message('m1', 5) + message('old-inline-sidechain', 99, { isSidechain: true }));
  fs.writeFileSync(path.join(project, sid, 'subagents', 'agent-x1.jsonl'), message('s1', 1, { isSidechain: true, agentId: 'x1' }) + message('s1', 2, { isSidechain: true, agentId: 'x1' }));
  fs.writeFileSync(path.join(project, sid, 'subagents', 'workflows', 'wf1', 'agent-y1.jsonl'), message('w1', 3, { isSidechain: true, agentId: 'y1' }) + message('w2', 4, { isSidechain: true, agentId: 'y1', sessionId: 'someone-else' }));
  const s = { id: `claude:${sid}`, agent: 'claude', sessionId: sid, transcriptPath: main, children: { x1: { id: 'x1', status: 'stopped' } } };
  const u = new Usage({ db, sessions: { [s.id]: s }, runs: {} }, { rates: () => rates });
  u.collect(s); u.collectChildren(s);
  const out = u.session(s.id);
  assert.equal(out.total, 15, 'direct: the main thread only');
  assert.deepEqual([out.children.total, out.children.workers, out.children.events], [12 + 13, 2, 2], 'streamed samples keep their final usage; another session\'s line is not counted');
  assert.equal(out.children.coverage, 'partial', 'a line from another session is disclosed');
  assert.equal(out.combined.total, 40);
  assert.ok(db.db.prepare('SELECT count(*) AS n FROM usage_events WHERE session_id LIKE ?').get(`${s.id}/%`).n === 2);
});

test('the installed catalog prices archived rows on read; saved, mixed and unknown rates stay honest', async t => {
  const { db } = fixture(t);
  const { builtinModels } = await import('@earendil-works/pi-ai/providers/all');
  const models = builtinModels({});
  const u = new Usage({ db, sessions: {}, runs: {} }, { rates: (agent, model) => catalogUsageRates(models, agent, model) });
  const insert = db.db.prepare('INSERT INTO usage_events (session_id,event_key,ts,model,run_id,role,data) VALUES (?,?,?,?,?,?,?)');
  const seed = (sid, key, event) => insert.run(sid, key, 1, event.model, null, null, JSON.stringify({ key, ...event }));
  const codex = { source: 'codex transcript', input: 9_000, cacheRead: 1_000, cacheWrite: 0, output: 500, reasoning: 100, requestUsage: null };
  // Rows saved while the catalog had no price for these models.
  seed('codex:astra', 'a', { ...codex, model: 'gpt-6.3-astra', cost: null });
  seed('codex:sol', 's', { ...codex, model: 'gpt-6.2-sol', cost: null });
  seed('claude:fable', 'f', { model: 'claude-fable-5-2', source: 'claude transcript', input: 100, cacheRead: 10_000, cacheWrite: 2_000, cacheWrite1h: 1_000, output: 300, cost: null });
  for (const [sid, expected] of [['codex:astra', (9000 * 8 + 1000 * 0.4 + 500 * 40) / 1e6], ['codex:sol', (9000 * 2 + 1000 * 0.1 + 500 * 10) / 1e6], ['claude:fable', (100 * 8 + 10_000 * 0.2 + 2000 * 10 + 300 * 40 + 1000 * (16 - 10)) / 1e6]]) {
    const s = u.session(sid);
    assert.ok(Math.abs(s.estimatedCost - expected) < 1e-12, `${sid}: ${s.estimatedCost} vs ${expected}`);
    assert.deepEqual([s.unpricedEvents, s.recoveredEvents, Object.keys(s.rateSources)], [0, 1, ['@earendil-works/pi-ai installed model catalog']]);
  }
  // A saved estimate is kept as saved; an unknown model and an ambiguous long-context delta stay unpriced.
  seed('codex:mixed', 'saved', { ...codex, model: 'gpt-6.3-astra', cost: 0.5, rates: { source: 'older catalog' } });
  seed('codex:mixed', 'recovered', { ...codex, model: 'gpt-6.3-astra', cost: null });
  seed('codex:mixed', 'unknown', { ...codex, model: 'gpt-9-unreleased', cost: null });
  seed('codex:mixed', 'tier', { ...codex, model: 'gpt-6.3-astra', input: 300_000, cost: null });
  const m = u.session('codex:mixed');
  assert.equal(m.estimatedCost, null, 'an incomplete total is never shown as the estimate');
  assert.ok(Math.abs(m.pricedCost - (0.5 + (9000 * 8 + 1000 * 0.4 + 500 * 40) / 1e6)) < 1e-12);
  assert.deepEqual([m.unpricedEvents, m.recoveredEvents, m.unpricedModels], [2, 1, ['gpt-6.3-astra', 'gpt-9-unreleased']]);
  assert.deepEqual(m.rateSources, { 'older catalog': 1, '@earendil-works/pi-ai installed model catalog': 1 });
  assert.equal(m.models['gpt-6.3-astra'].estimatedCost, null);
  assert.equal(u.rows('codex:mixed').find(r => r.key === 'recovered').cost, null, 'pricing on read never rewrites the archive');
});

test('another thread\'s request records leave this thread\'s own running totals counted', () => {
  const r = tokens(1000, 0, 10);
  const own = events('codex', parentMeta() + record('a-different-thread', 'x', tokens(7, 0, 7), tokens(7, 0, 7), 'm', 1) + count(r, r, 2), { nativeId: A });
  assert.deepEqual(own.map(e => e.input + e.output), [1010]);
});

/** What the reader before request records left: cumulative rows, with the price saved then, and a cursor without `reader`. */
function readBeforeRecords(db, sid, file, nativeId) {
  const state = { nativeId, legacy: true };
  const insert = db.db.prepare('INSERT OR IGNORE INTO usage_events (session_id,event_key,ts,model,run_id,role,data) VALUES (?,?,?,?,?,?,?)');
  for (const l of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const ev = usageEvent('codex', JSON.parse(l), state);
    if (ev) insert.run(sid, ev.key, ev.ts, ev.model, null, null, JSON.stringify({ ...ev, cost: 0.5, rates: { source: 'older catalog' } }));
  }
  delete state.legacy;
  const stat = fs.statSync(file); const head = fs.readFileSync(file).subarray(0, Math.min(512, stat.size));
  db.db.prepare('INSERT INTO usage_cursors VALUES (?,?,?) ON CONFLICT(session_id,file) DO UPDATE SET data=excluded.data')
    .run(sid, file, JSON.stringify({ ...state, pos: stat.size, size: stat.size, ino: String(stat.ino), headLen: head.length, headHash: sha(head.toString('base64')), updatedAt: 1 }));
}
const replace = (file) => { const copy = `${file}.copy`; fs.copyFileSync(file, copy); fs.renameSync(copy, file); }; // same bytes, fresh inode

test('a Codex file read before request records is re-read once: only records no stored row covers are added', t => {
  const { dir, db } = fixture(t);
  const file = path.join(dir, 'own.jsonl'); const sid = `codex:${A}`;
  const r1 = tokens(1000, 0, 10), r2 = tokens(2000, 0, 20), r3 = tokens(4000, 0, 40);
  const t2 = add(r1, r2), t3 = add(t2, r3);
  // A forked thread: the old reader took its first running total as the fork's baseline and never counted resp_1.
  fs.writeFileSync(file, line('session_meta', { id: A, session_id: A, forked_from_id: 'earlier-thread' }) + context('gpt-6.2-sol', 't', 1)
    + record(A, 'resp_1', r1, r1, 'gpt-6.2-sol', 2) + count(r1, r1, 2) + record(A, 'resp_2', r2, t2, 'gpt-6.2-sol', 3) + count(t2, r2, 3));
  readBeforeRecords(db, sid, file, A);
  fs.appendFileSync(file, record(A, 'resp_3', r3, t3, 'gpt-6.2-sol', 4) + count(t3, r3, 4));
  const s = { id: sid, agent: 'codex', sessionId: A, transcriptPath: file };
  const u = new Usage({ db, sessions: { [sid]: s }, runs: {} }, { rates: () => rates });
  u.collect(s); u.collect(s);
  let out = u.session(sid);
  assert.deepEqual([out.total, out.events, out.coverage], [7070, 3, 'complete'], 'the stored row for resp_2, plus resp_1 and resp_3');
  assert.deepEqual(u.rows(sid).filter(r => r.cost === 0.5).map(r => r.input + r.output), [2020], 'the stored row keeps its saved price');
  // Rotation to a byte-identical file with a fresh inode re-reads it without charging anything again.
  replace(file);
  u.collect(s);
  out = u.session(sid);
  assert.deepEqual([out.total, out.events], [7070, 3]);
});

test('a byte-identical replacement of a file read before request records charges nothing twice', t => {
  const { dir, db } = fixture(t);
  const file = path.join(dir, 'own.jsonl'); const sid = `codex:${A}`;
  const r = tokens(500, 0, 55);
  fs.writeFileSync(file, parentMeta() + context('gpt-6.2-sol', 't', 1) + record(A, 'resp_1', r, r, 'gpt-6.2-sol', 2) + count(r, r, 2));
  readBeforeRecords(db, sid, file, A);
  replace(file);
  const s = { id: sid, agent: 'codex', sessionId: A, transcriptPath: file };
  const u = new Usage({ db, sessions: { [sid]: s }, runs: {} }, { rates: () => rates });
  u.collect(s);
  assert.deepEqual([u.session(sid).total, u.session(sid).events], [555, 1]);
});

test('a file too large to replay keeps stored rows, adds only later records and is labelled partial', t => {
  const { dir, db } = fixture(t);
  const file = path.join(dir, 'own.jsonl'); const sid = `codex:${A}`;
  const r1 = tokens(1000, 0, 10), r2 = tokens(2000, 0, 20), t2 = add(r1, r2), t3 = add(t2, r1);
  fs.writeFileSync(file, parentMeta() + context('m', 't', 1) + record(A, 'resp_1', r1, r1, 'm', 2) + count(r1, r1, 2) + record(A, 'resp_2', r2, t2, 'm', 3) + count(t2, r2, 3));
  readBeforeRecords(db, sid, file, A);
  fs.appendFileSync(file, record(A, 'resp_3', r1, t3, 'm', 4) + count(t3, r1, 4));
  const s = { id: sid, agent: 'codex', sessionId: A, transcriptPath: file };
  const u = new Usage({ db, sessions: { [sid]: s }, runs: {} }, { rates: () => rates });
  u.replayBytes = 64;
  u.collect(s);
  const out = u.session(sid);
  assert.deepEqual([out.total, out.events, out.coverage], [4040, 3, 'partial']);
});

test('Claude workers: unread files and a hook-named worker without a file leave totals partial; repeated requests count once', t => {
  const { dir, db } = fixture(t);
  const sid = 'bbbb1111-2222-4333-8444-555566667777';
  const project = path.join(dir, 'projects', '-w'); const sub = path.join(project, sid, 'subagents');
  const main = path.join(project, `${sid}.jsonl`);
  const message = (id, output, extra = {}) => JSON.stringify({ type: 'assistant', sessionId: sid, isSidechain: true, timestamp: ts(1), message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: output } }, ...extra }) + '\n';
  fs.mkdirSync(path.join(sub, 'workflows', 'wf1'), { recursive: true });
  fs.writeFileSync(main, message('p1', 5, { isSidechain: false }));
  for (let i = 0; i < 32; i++) fs.writeFileSync(path.join(sub, `agent-w${String(i).padStart(2, '0')}.jsonl`), message(`w${i}`, 1));
  // A flat worker and a workflow worker both carry s1 (the workflow copy is an earlier streamed sample) and a copy of the parent's p1.
  fs.writeFileSync(path.join(sub, 'agent-x1.jsonl'), message('s1', 2));
  fs.writeFileSync(path.join(sub, 'workflows', 'wf1', 'agent-y1.jsonl'), message('s1', 1) + message('p1', 5));
  const s = { id: `claude:${sid}`, agent: 'claude', sessionId: sid, transcriptPath: main };
  const u = new Usage({ db, sessions: { [s.id]: s }, runs: {} }, { rates: () => rates });
  u.collect(s); u.collectChildren(s);
  let out = u.session(s.id);
  assert.deepEqual([out.children.workers, out.children.coverage], [34, 'partial'], '16 of 34 files read');
  u.collectChildren(s); u.collectChildren(s);
  out = u.session(s.id);
  assert.deepEqual([out.total, out.children.events, out.children.total, out.children.coverage], [15, 33, 32 * 11 + 12, 'complete']);
  assert.deepEqual([out.combined.events, out.combined.total], [34, 15 + 32 * 11 + 12]);
  // A worker named by a hook but with no file of its own.
  s.children = { ghost: { id: 'ghost', status: 'running' } };
  u.childSeen(s.id); u.collectChildren(s);
  out = u.session(s.id);
  assert.deepEqual([out.children.workers, out.children.coverage], [35, 'partial']);
});

test('a Codex worker found after its parent was totalled reaches the parent\'s totals', t => {
  const { dir, db } = fixture(t);
  const parentFile = path.join(dir, 'parent.jsonl'), childFile = path.join(dir, 'child.jsonl');
  const p = tokens(1000, 0, 10), c = tokens(3000, 0, 30);
  fs.writeFileSync(parentFile, parentMeta() + record(A, 'resp_1', p, p, 'm', 1) + count(p, p, 1));
  fs.writeFileSync(childFile, childMeta() + parentMeta() + record(A, 'resp_1', p, p, 'm', 1) + record(B, 'resp_3', c, c, 'm', 3) + count(c, c, 3));
  const parent = { id: `codex:${A}`, agent: 'codex', sessionId: A, transcriptPath: parentFile };
  const child = { id: `codex:${B}`, agent: 'codex', sessionId: B, transcriptPath: childFile, helper: true, helperKind: 'thread_spawn sub-agent', parentThreadId: A };
  const hub = { db, sessions: { [parent.id]: parent }, runs: {} };
  const u = new Usage(hub, { rates: () => rates });
  u.collect(parent); u.collect(child); // the worker's rows are already on record (read before a restart)
  assert.equal(u.session(parent.id).children, undefined);
  hub.sessions[child.id] = child; // discovery lists it later
  const out = u.session(parent.id);
  assert.deepEqual([out.total, out.children.total, out.combined.total], [1010, 3030, 4040]);
});

test('upgrade matches each stored single-request row to one record with exactly its usage, whatever the running totals say', t => {
  const { dir, db } = fixture(t);
  const file = path.join(dir, 'own.jsonl'); const sid = `codex:${A}`;
  const a = tokens(90, 0, 10), b = tokens(80, 0, 20), c = tokens(50, 0, 5), d = tokens(30, 0, 3);
  const thread = (n) => tokens(n, 0, 0); // record running totals: they do not line up with token_count totals
  fs.writeFileSync(file, parentMeta() + context('m', 't', 1)
    // a and b are made (thread totals 100, 200); only b reaches a token_count, at total 100.
    + record(A, 'resp_a', a, thread(100), 'm', 1) + record(A, 'resp_b', b, thread(200), 'm', 2) + count(b, b, 2)
    // The running total resets: the old reader charged `last` (c).
    + record(A, 'resp_c', c, thread(255), 'm', 3) + count(c, c, 3)
    // Three requests with identical usage on distinct ids; only two reached a token_count.
    + record(A, 'resp_d1', d, thread(288), 'm', 4) + count(add(c, d), d, 4)
    + record(A, 'resp_d2', d, thread(321), 'm', 5) + count(add(add(c, d), d), d, 5)
    + record(A, 'resp_d3', d, thread(354), 'm', 6));
  readBeforeRecords(db, sid, file, A);
  assert.deepEqual(db.db.prepare('SELECT count(*) AS n FROM usage_events').get().n, 4, 'b, c, d, d were charged');
  const s = { id: sid, agent: 'codex', sessionId: A, transcriptPath: file };
  const u = new Usage({ db, sessions: { [sid]: s }, runs: {} }, { rates: () => rates });
  u.collect(s);
  const out = u.session(sid);
  assert.deepEqual([out.total, out.events, out.coverage], [100 + 100 + 55 + 33 * 3, 6, 'complete'], 'a and the third d are added; b, c and both charged d are not charged again');
  assert.deepEqual(u.rows(sid).filter(r => r.record).map(r => r.key).sort(), ['codex-response:resp_a', 'codex-response:resp_d3']);
});

test('upgrade takes records inside a stored row of several requests as charged, and says partial when they do not add up', t => {
  const { dir, db } = fixture(t);
  const file = path.join(dir, 'own.jsonl'); const sid = `codex:${A}`;
  const g = tokens(40, 0, 4), h = tokens(60, 0, 6), k = tokens(10, 0, 1);
  // g and h share one running-total interval: the old reader stored one row of both (no single request).
  fs.writeFileSync(file, parentMeta() + context('m', 't', 1) + record(A, 'resp_g', g, g, 'm', 1) + record(A, 'resp_h', h, add(g, h), 'm', 2) + count(add(g, h), h, 2));
  readBeforeRecords(db, sid, file, A);
  const s = { id: sid, agent: 'codex', sessionId: A, transcriptPath: file };
  let u = new Usage({ db, sessions: { [sid]: s }, runs: {} }, { rates: () => rates });
  u.collect(s);
  assert.deepEqual([u.session(sid).total, u.session(sid).events, u.session(sid).coverage], [110, 1, 'complete']);
  // Another session's copy, where a third request inside that interval has no token_count of its own.
  const other = path.join(dir, 'other.jsonl'); const sid2 = `codex:${B}`;
  const meta2 = line('session_meta', { id: B, session_id: B });
  fs.writeFileSync(other, meta2 + record(B, 'resp_g', g, g, 'm', 1) + count(add(g, h), h, 2));
  readBeforeRecords(db, sid2, other, B);
  fs.writeFileSync(other, meta2 + record(B, 'resp_g', g, g, 'm', 1) + record(B, 'resp_k', k, add(g, k), 'm', 2) + count(add(g, h), h, 2));
  const s2 = { id: sid2, agent: 'codex', sessionId: B, transcriptPath: other };
  u = new Usage({ db, sessions: { [sid2]: s2 }, runs: {} }, { rates: () => rates });
  u.collect(s2);
  assert.deepEqual([u.session(sid2).total, u.session(sid2).events, u.session(sid2).coverage], [110, 1, 'partial'], 'nothing charged twice; the mismatch is disclosed');
});

test('legacy matching groups rows with the same millisecond and consumes each response id once', t => {
  const { dir } = fixture(t);
  const file = path.join(dir, 'tied.jsonl');
  const a = tokens(100, 0, 10), b = tokens(40, 0, 4), c = tokens(60, 0, 6);
  const row = { ts: Date.parse(ts(2)), input: 100, output: 10, requestUsage: a };
  const aggregate = { ...row, requestUsage: null };
  const rec = (id, usage) => record(A, id, usage, usage, 'm', 2);
  fs.writeFileSync(file, parentMeta() + rec('a', a) + rec('b', b) + rec('c', c));
  for (const rows of [[row, aggregate], [aggregate, row]]) {
    const coverage = legacyCoverage(file, A, rows);
    assert.equal(coverage.partial, false);
    assert.deepEqual([...coverage.covered].sort(), ['codex-response:a', 'codex-response:b', 'codex-response:c']);
  }
  fs.writeFileSync(file, parentMeta() + rec('x', a) + rec('x', a) + rec('y', a) + rec('z', a));
  const distinct = legacyCoverage(file, A, [row, { ...row }]);
  assert.deepEqual([...distinct.covered].sort(), ['codex-response:x', 'codex-response:y']);
});
