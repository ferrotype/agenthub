// Codex thread discovery from ~/.codex (rollouts + session index).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startHub, sleep } from './helpers.mjs';

const RECENT = '01a1aaaa-0000-7000-8000-000000000001';
const OLD = '01a1bbbb-0000-7000-8000-000000000002';
const two = (n) => String(n).padStart(2, '0');

function writeRollout(home, id, { cwd, originator, ageMs, text, source = 'vscode', parent = null }) {
  const d = new Date(Date.now() - ageMs);
  const dir = path.join(home, '.codex', 'sessions', String(d.getFullYear()), two(d.getMonth() + 1), two(d.getDate()));
  fs.mkdirSync(dir, { recursive: true });
  const stamp = d.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(dir, `rollout-${stamp}-${id}.jsonl`);
  const ts = d.toISOString();
  const lines = [
    { timestamp: ts, type: 'session_meta', payload: { id, timestamp: ts, cwd, originator, cli_version: '0.163.0', source, ...(parent ? { parent_thread_id: parent } : {}) } },
    { timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello there' }] } },
    { timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.utimesSync(file, d, d);
  return file;
}

test('recent Codex threads are discovered from ~/.codex, named from the index, pushable, and taken over by hooks', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-discovery-'));
  const fakeHome = path.join(home, 'HOME');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-discovery-cwd-'));
  writeRollout(fakeHome, RECENT, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'the recent answer' });
  writeRollout(fakeHome, OLD, { cwd, originator: 'codex_exec', ageMs: 2 * 86_400_000, text: 'old answer' });
  fs.writeFileSync(path.join(fakeHome, '.codex', 'session_index.jsonl'), [
    JSON.stringify({ id: RECENT, thread_name: 'Older name', updated_at: new Date(Date.now() - 120_000).toISOString() }),
    JSON.stringify({ id: RECENT, thread_name: 'Recent thread', updated_at: new Date(Date.now() - 60_000).toISOString() }),
  ].join('\n') + '\n');
  const H = await startHub({ home });
  try {
    const st = await H.until((s) => s.sessions.some((x) => x.id === `codex:${RECENT}`) && s.sessions.some((x) => x.id === `codex:${OLD}`), 8000);
    const recent = st.sessions.find((x) => x.id === `codex:${RECENT}`);
    const old = st.sessions.find((x) => x.id === `codex:${OLD}`);
    assert.equal(recent.status, 'idle'); assert.equal(recent.name, 'Recent thread', 'last index line wins'); assert.equal(recent.originator, 'Codex Desktop'); assert.equal(recent.cwd, cwd); assert.equal(recent.discovered, true);
    assert.equal(old.status, 'ended'); assert.equal(old.endReason, 'inactive'); assert.equal(old.originator, 'codex_exec');
    assert.match(H.log(), /discovered 2 codex thread/);
    // the transcript comes from the rollout
    const tr = (await H.api(`/api/sessions/codex:${RECENT}/transcript`)).body;
    assert.ok(JSON.stringify(tr).includes('the recent answer'), 'transcript readable');
    // a message for a discovered thread goes into Codex's own per-thread queue (codex keeps it until the thread runs again)
    const sent = await H.api(`/api/sessions/codex:${RECENT}/send`, { text: 'hub says hi' });
    assert.equal(sent.body.transport, 'codex-queue', JSON.stringify(sent.body));
    assert.ok((await H.api(`/api/sessions/codex:${RECENT}`)).body.messages.some((m) => m.kind === 'hub' && m.transport === 'codex-queue'));
    // a thread Codex does not know (hooks only, no rollout) falls back to the hub's outbox with an alert that says how to reach it
    await H.hook('codex', 'no-rollout-1', 'SessionStart', { source: 'startup', cwd });
    const fb = await H.api('/api/sessions/codex:no-rollout-1/send', { text: 'later' });
    assert.equal(fb.body.transport, 'outbox-next-prompt');
    assert.equal((await H.api('/api/sessions/codex:no-rollout-1')).body.outbox.length, 1, 'waits in the hub outbox for its next prompt');
    // a hook from the discovered thread takes over without creating a duplicate
    await H.hook('codex', RECENT, 'SessionStart', { source: 'resume', cwd });
    await H.hook('codex', RECENT, 'UserPromptSubmit', { prompt: 'continuing', cwd });
    const after = (await H.api('/api/state')).body;
    assert.equal(after.sessions.filter((x) => x.id === `codex:${RECENT}`).length, 1);
    const live = after.sessions.find((x) => x.id === `codex:${RECENT}`);
    assert.equal(live.status, 'working'); assert.equal(live.name, 'Recent thread'); assert.equal(live.hookSeen, true);
    // the second sync pass changes nothing
    await sleep(200);
    assert.equal((await H.api('/api/state')).body.sessions.filter((x) => x.agent === 'codex').length, 3);
  } finally { await H.stop(); }
});

test('discovery can be switched off', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-discovery-off-'));
  writeRollout(path.join(home, 'HOME'), RECENT, { cwd: home, originator: 'Codex Desktop', ageMs: 60_000, text: 'x' });
  const H = await startHub({ home, env: { AGENTHUB_CODEX_DISCOVER_DAYS: '0' } });
  try {
    await sleep(500);
    assert.equal((await H.api('/api/state')).body.sessions.filter((x) => x.agent === 'codex').length, 0);
  } finally { await H.stop(); }
});

const GUARDIAN = '01a1cccc-0000-7000-8000-000000000003';
const SPAWNED = '01a1dddd-0000-7000-8000-000000000004';
test('sub-agent threads (Guardian reviews, spawned sub-threads) are helpers: discovered or hooked, never listed', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-subagent-'));
  const fakeHome = path.join(home, 'HOME');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-subagent-cwd-'));
  writeRollout(fakeHome, RECENT, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'main thread' });
  const g = writeRollout(fakeHome, GUARDIAN, { cwd, originator: 'Codex Desktop', ageMs: 30_000, text: 'review', source: { subagent: { other: 'guardian' } }, parent: RECENT });
  const sp = writeRollout(fakeHome, SPAWNED, { cwd, originator: 'Codex Desktop', ageMs: 20_000, text: 'child', source: { subagent: 'thread_spawn' }, parent: RECENT });
  fs.writeFileSync(path.join(fakeHome, '.codex', 'session_index.jsonl'), JSON.stringify({ id: GUARDIAN, thread_name: 'Guardian review', updated_at: new Date().toISOString() }) + '\n');
  const H = await startHub({ home });
  try {
    const st = await H.until((s) => s.sessions.some((x) => x.id === `codex:${RECENT}`), 8000);
    assert.ok(!st.sessions.some((x) => x.id === `codex:${GUARDIAN}`), 'Guardian review not listed');
    assert.ok(!st.sessions.some((x) => x.id === `codex:${SPAWNED}`), 'spawned sub-thread not listed');
    const gs = (await H.api(`/api/sessions/codex:${GUARDIAN}`)).body;
    assert.equal(gs.helper, true); assert.equal(gs.helperKind, 'guardian sub-agent'); assert.equal(gs.parentThreadId, RECENT); assert.equal(gs.name, 'Guardian review');
    assert.equal((await H.api(`/api/sessions/codex:${SPAWNED}`)).body.helperKind, 'thread_spawn sub-agent');
    // a sub-agent thread that reports through hooks before discovery sees it is hidden from its first event
    const HOOKED = '01a1eeee-0000-7000-8000-000000000005';
    const hf = writeRollout(fakeHome, HOOKED, { cwd, originator: 'Codex Desktop', ageMs: 1000, text: 'x', source: { subagent: 'compact' }, parent: RECENT });
    await H.hook('codex', HOOKED, 'SessionStart', { source: 'startup', cwd, transcript_path: hf });
    await H.hook('codex', HOOKED, 'UserPromptSubmit', { prompt: 'compacting', cwd, transcript_path: hf });
    const after = (await H.api('/api/state')).body;
    assert.ok(!after.sessions.some((x) => x.id === `codex:${HOOKED}`), 'hooked sub-agent not listed');
    assert.equal((await H.api(`/api/sessions/codex:${HOOKED}`)).body.helperKind, 'compact sub-agent');
    assert.ok(after.sessions.some((x) => x.id === `codex:${RECENT}`), 'the parent thread stays');
    void g; void sp;
  } finally { await H.stop(); }
});

test('a persisted session whose rollout header turns out to be a sub-agent is hidden at the next start', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-loadpass-'));
  const fakeHome = path.join(home, 'HOME');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-loadpass-cwd-'));
  const PERSISTED = '01a1ffff-0000-7000-8000-000000000006';
  const file = writeRollout(fakeHome, PERSISTED, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'x' }); // looks like a user thread
  let H = await startHub({ home, env: { AGENTHUB_CODEX_DISCOVER_DAYS: '0' } });
  try {
    await H.hook('codex', PERSISTED, 'SessionStart', { source: 'startup', cwd, transcript_path: file });
    assert.ok((await H.api('/api/state')).body.sessions.some((x) => x.id === `codex:${PERSISTED}`), 'listed while the header says user thread');
    await sleep(400); // store debounce
  } finally { await H.stop(); }
  // the header is re-read at load: now it says sub-agent
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const meta = JSON.parse(lines[0]); meta.payload.source = { subagent: { other: 'guardian' } }; meta.payload.parent_thread_id = RECENT; lines[0] = JSON.stringify(meta);
  fs.writeFileSync(file, lines.join('\n'));
  H = await startHub({ home, env: { AGENTHUB_CODEX_DISCOVER_DAYS: '0' } });
  try {
    assert.ok(!(await H.api('/api/state')).body.sessions.some((x) => x.id === `codex:${PERSISTED}`), 'hidden after restart');
    assert.equal((await H.api(`/api/sessions/codex:${PERSISTED}`)).body.helperKind, 'guardian sub-agent');
    assert.match(H.log(), /guardian sub-agent thread; hidden/);
  } finally { await H.stop(); }
});

test('Codex index renames refresh index and legacy names on both sync paths, keep user names, never flip back, and persist', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-rename-'));
  const fakeHome = path.join(home, 'HOME');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-rename-cwd-'));
  const LEG = '01a1abab-0000-7000-8000-000000000011'; // recent: renamed by discovery (syncCodexThreads) and syncRegistry
  const USR = '01a1acac-0000-7000-8000-000000000012'; // named by hand in AgentHub
  const OLDT = '01a1adad-0000-7000-8000-000000000013'; // outside the discovery window: only syncRegistry sees it
  writeRollout(fakeHome, LEG, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'legacy' });
  writeRollout(fakeHome, USR, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'user' });
  writeRollout(fakeHome, OLDT, { cwd, originator: 'codex_exec', ageMs: 6 * 86_400_000, text: 'old' });
  const indexFile = path.join(fakeHome, '.codex', 'session_index.jsonl');
  let clock = Date.now() - 600_000;
  const rename = (id, name, at = (clock += 1000)) => fs.appendFileSync(indexFile, JSON.stringify({ id, thread_name: name, updated_at: new Date(at).toISOString() }) + '\n');
  rename(LEG, 'First title'); rename(USR, 'Index title');
  const named = async (H, want, ms = 12_000) => {
    const st = await H.until((s) => Object.entries(want).every(([id, name]) => s.sessions.find((x) => x.id === `codex:${id}`)?.name === name), ms);
    for (const [id, name] of Object.entries(want)) assert.equal(st.sessions.find((x) => x.id === `codex:${id}`)?.name, name, id);
    return st;
  };
  const renames = (H, id) => H.log().split('\n').filter((l) => l.includes(`codex:${id} renamed from the Codex index`)).length;

  let H = await startHub({ home });
  try {
    await named(H, { [LEG]: 'First title', [USR]: 'Index title' });
    await H.hook('codex', OLDT, 'SessionStart', { source: 'resume', cwd });
    assert.equal((await H.api(`/api/sessions/codex:${USR}/name`, { name: 'My name' })).status, 200);
    await sleep(400); // store debounce
  } finally { await H.stop(); }
  // A name recorded before names had a source (the old fill-only path): no nameSource, an outdated title.
  const db = new DatabaseSync(path.join(home, 'hub', 'state.db'));
  try {
    const row = db.prepare('SELECT data FROM sessions WHERE id = ?').get(`codex:${LEG}`);
    const data = JSON.parse(row.data); data.name = 'Legacy stale title'; delete data.nameSource; delete data.indexName; delete data.indexNameAt;
    db.prepare('UPDATE sessions SET data = ? WHERE id = ?').run(JSON.stringify(data), `codex:${LEG}`);
  } finally { db.close(); }

  H = await startHub({ home });
  const events = [];
  const ac = new AbortController();
  try {
    const sse = await fetch(`${H.base}/events`, { signal: ac.signal });
    (async () => { const dec = new TextDecoder(); try { for await (const c of sse.body) events.push(dec.decode(c)); } catch { /* aborted */ } })();
    let st = await named(H, { [LEG]: 'First title', [USR]: 'My name' });
    assert.equal(st.sessions.find((x) => x.id === `codex:${LEG}`).nameSource, 'index', 'a legacy name takes the index title and its source');
    assert.equal(st.sessions.find((x) => x.id === `codex:${USR}`).nameSource, 'user');
    // First rename in Codex: discovery and the registry pass both apply it once.
    rename(LEG, 'Second title'); rename(USR, 'Index title 2'); rename(OLDT, 'Old thread renamed');
    await named(H, { [LEG]: 'Second title', [USR]: 'My name', [OLDT]: 'Old thread renamed' });
    // Second rename, then a line whose timestamp is older than the applied one: the newer title stays.
    rename(LEG, 'Third title');
    await named(H, { [LEG]: 'Third title' });
    rename(LEG, 'Out-of-order older title', Date.now() - 3_600_000);
    await sleep(6000); // more than a registry sync interval (5 s)
    st = await named(H, { [LEG]: 'Third title', [USR]: 'My name', [OLDT]: 'Old thread renamed' }, 100);
    assert.equal(renames(H, LEG), 3, 'legacy → first, → second, → third: each applied once, no flip-flop between the sync paths');
    assert.equal(renames(H, USR), 0, 'a user name is never replaced');
    assert.ok(events.join('').includes('"name":"Third title"'), 'the rename reached the UI as a session update');
    // A SessionStart hook carrying an older title after the newer index title was applied: the index title comes back and stays.
    await H.hook('codex', LEG, 'SessionStart', { source: 'resume', cwd, session_title: 'First title' });
    assert.equal((await H.api(`/api/sessions/codex:${LEG}`)).body.name, 'First title');
    st = await named(H, { [LEG]: 'Third title' });
    assert.equal(st.sessions.find((x) => x.id === `codex:${LEG}`).nameSource, 'index');
    await sleep(5500);
    await named(H, { [LEG]: 'Third title' }, 100);
    assert.equal(renames(H, LEG), 4, 'one correction back to the index title, then stable');
    // A hand-set name survives a hook title too.
    await H.hook('codex', USR, 'SessionStart', { source: 'resume', cwd, session_title: 'Hook title' });
    assert.equal((await H.api(`/api/sessions/codex:${USR}`)).body.name, 'My name');
    // Clearing the hand-set name hands the session back to the index.
    await H.api(`/api/sessions/codex:${USR}/name`, { name: '' });
    await named(H, { [USR]: 'Index title 2' });
    await sleep(400);
  } finally { ac.abort(); await H.stop(); }

  // Restart: the refreshed names and the last applied titles persist; nothing is renamed again.
  H = await startHub({ home });
  try {
    const st = await named(H, { [LEG]: 'Third title', [USR]: 'Index title 2', [OLDT]: 'Old thread renamed' });
    await sleep(5500);
    assert.equal(renames(H, LEG) + renames(H, USR) + renames(H, OLDT), 0, H.log());
    assert.equal(st.sessions.find((x) => x.id === `codex:${OLDT}`).nameSource, 'index');
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('a launch label gives way to a Codex title recorded after the launch, never to an older one', async () => {
  const H = await startHub();
  const LAUNCHED = '01a1aeae-0000-7000-8000-000000000014';
  const indexFile = path.join(H.fakeHome, '.codex', 'session_index.jsonl');
  const title = (name, at) => fs.appendFileSync(indexFile, JSON.stringify({ id: LAUNCHED, thread_name: name, updated_at: new Date(at).toISOString() }) + '\n');
  try {
    title('Title from before the launch', Date.now() - 3_600_000);
    const run = (await H.api('/api/runs', { flowId: 'review-only', launch: { reviewer: { provider: 'codex-app', cwd: H.tmp } } })).body;
    const prompt = new URL(run.launch.reviewer.url).searchParams.get('prompt');
    await H.hook('codex', LAUNCHED, 'UserPromptSubmit', { prompt });
    await H.until((s) => s.runs.find((r) => r.id === run.id)?.status === 'running');
    const label = (await H.api(`/api/sessions/codex:${LAUNCHED}`)).body;
    assert.equal(label.nameSource, 'launch'); assert.match(label.name, new RegExp(`run ${run.id}`));
    await sleep(5500); // a registry sync with the older index title
    assert.equal((await H.api(`/api/sessions/codex:${LAUNCHED}`)).body.name, label.name, 'an index title older than the label does not replace it');
    title('Renamed in Codex', Date.now());
    const st = await H.until((s) => s.sessions.find((x) => x.id === `codex:${LAUNCHED}`)?.name === 'Renamed in Codex', 12_000);
    assert.equal(st.sessions.find((x) => x.id === `codex:${LAUNCHED}`)?.nameSource, 'index');
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); }
});
