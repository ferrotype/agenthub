import { startCodeHub as startHub } from '../code-fixture.mjs';
// Codex thread discovery from ~/.codex (rollouts + session index).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sleep } from '../helpers.mjs';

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
  const cwd = path.join(home, 'workspace'); fs.mkdirSync(cwd);
  writeRollout(fakeHome, RECENT, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'the recent answer' });
  writeRollout(fakeHome, OLD, { cwd, originator: 'codex_exec', ageMs: 2 * 86_400_000, text: 'old answer' });
  fs.writeFileSync(path.join(fakeHome, '.codex', 'session_index.jsonl'), [
    JSON.stringify({ id: RECENT, thread_name: 'Older name', updated_at: new Date(Date.now() - 120_000).toISOString() }),
    JSON.stringify({ id: RECENT, thread_name: 'Recent thread', updated_at: new Date(Date.now() - 60_000).toISOString() }),
  ].join('\n') + '\n');
  // This test covers queue success as well as fallback. Opt into a deterministic
  // queue implementation rather than relying on an installed Codex CLI.
  const bin = path.join(home, 'queue-bin'), queued = path.join(home, 'queued.json');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] !== 'queue' || !args.includes(${JSON.stringify(`--thread=${RECENT}`)})) process.exit(1);
require('node:fs').writeFileSync(${JSON.stringify(queued)}, JSON.stringify(args));
`, { mode: 0o755 });
  const H = await startHub({ home, env: { PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` } });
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
    // A discovered thread uses the configured queue transport with its raw thread ID.
    const sent = await H.api(`/api/sessions/codex:${RECENT}/send`, { text: 'hub says hi' });
    assert.equal(sent.body.transport, 'codex-queue', JSON.stringify(sent.body));
    assert.deepEqual(JSON.parse(fs.readFileSync(queued, 'utf8')), ['queue', `--thread=${RECENT}`, '--message=hub says hi']);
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
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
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
    const run = (await H.api('/api/runs', { flowId: 'review-only', launch: { reviewer: { provider: 'codex-app', cwd: H.repo } } })).body;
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

// ---------------------------------------------------------------- Codex thread catalog (~/.codex/state_5.sqlite)
const CURRENT_COLUMNS = 'id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, model_provider TEXT, cwd TEXT, title TEXT, has_user_event INTEGER, archived INTEGER, cli_version TEXT, first_user_message TEXT, model TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, thread_source TEXT, preview TEXT, name TEXT, originator TEXT';
const OLDER_COLUMNS = 'id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, cwd TEXT, title TEXT, has_user_event INTEGER, archived INTEGER, cli_version TEXT, first_user_message TEXT, model TEXT, thread_source TEXT';

/** A disposable Codex thread catalog with the columns of one Codex build; rows give only the columns that build has. */
function writeCatalog(file, columns, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS threads (${columns})`);
    for (const r of rows) {
      const keys = Object.keys(r);
      db.prepare(`INSERT OR REPLACE INTO threads (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => r[k]));
    }
  } finally { db.close(); }
}
const row = (id, { ageMs, ...rest }) => {
  const at = Date.now() - ageMs;
  return { id, created_at: Math.floor((at - 60_000) / 1000), updated_at: Math.floor(at / 1000), created_at_ms: at - 60_000, updated_at_ms: at, source: 'vscode', thread_source: 'user', has_user_event: 0, archived: 0, first_user_message: 'secret prompt text', ...rest };
};
const olderRow = (id, { ageMs, ...rest }) => {
  const at = Date.now() - ageMs;
  return { id, created_at: Math.floor((at - 60_000) / 1000), updated_at: Math.floor(at / 1000), source: 'cli', thread_source: 'user', has_user_event: 0, archived: 0, first_user_message: 'secret prompt text', ...rest };
};
const digest = (file) => fs.readFileSync(file).toString('base64');

test('the Codex thread catalog lists every unarchived user chat, with or without a rollout, named as the desktop app names it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-'));
  const fakeHome = path.join(home, 'HOME');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-cwd-'));
  const OLDCAT = '01a2aaaa-0000-7000-8000-000000000021'; // 60 days old, no rollout file, renamed in the desktop app
  const FORK = '01a2bbbb-0000-7000-8000-000000000022'; // a fork the user made: recent rollout naming its origin
  const DUP = '01a2cccc-0000-7000-8000-000000000023'; // in both catalogs and a recent rollout
  const CLI = '01a2dddd-0000-7000-8000-000000000024'; // older catalog only (no name column): first-prompt title
  const ARCH = '01a2eeee-0000-7000-8000-000000000025'; // archived, though its rollout is recent
  const GUARD = '01a2ffff-0000-7000-8000-000000000026'; // Guardian review (source JSON)
  const HELPER = '01a2abab-0000-7000-8000-000000000027'; // helper identified by thread_source only
  const SPAWN = '01a2acac-0000-7000-8000-000000000028'; // spawned sub-agent with a recent rollout
  const current = path.join(fakeHome, '.codex', 'state_5.sqlite');
  const older = path.join(fakeHome, '.codex', 'sqlite', 'state_5.sqlite');
  const missingRollout = path.join(fakeHome, '.codex', 'sessions', '2026', '08', '28', `rollout-2026-08-28T10-00-00-${OLDCAT}.jsonl`);
  const forkFile = writeRollout(fakeHome, FORK, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'forked answer', source: 'vscode' });
  const forkLines = fs.readFileSync(forkFile, 'utf8').split('\n');
  const forkMeta = JSON.parse(forkLines[0]); Object.assign(forkMeta.payload, { forked_from_id: DUP, parent_thread_id: DUP, thread_source: 'user' }); forkLines[0] = JSON.stringify(forkMeta);
  fs.writeFileSync(forkFile, forkLines.join('\n'));
  const dupFile = writeRollout(fakeHome, DUP, { cwd, originator: 'Codex Desktop', ageMs: 30_000, text: 'dup answer' });
  writeRollout(fakeHome, ARCH, { cwd, originator: 'Codex Desktop', ageMs: 30_000, text: 'archived answer' });
  writeRollout(fakeHome, SPAWN, { cwd, originator: 'Codex Desktop', ageMs: 30_000, text: 'child', source: 'vscode' }); // the header does not say sub-agent; the catalog does
  writeCatalog(current, CURRENT_COLUMNS, [
    row(OLDCAT, { ageMs: 60 * 86_400_000, cwd, model: 'gpt-5.5-codex', name: 'Cleanup', title: 'please clean up the repo and remove all the dead code', rollout_path: missingRollout, originator: 'Codex Desktop' }),
    row(FORK, { ageMs: 60_000, cwd, name: 'Forked chat', rollout_path: forkFile }),
    row(DUP, { ageMs: 30_000, cwd, model: 'gpt-5.5', name: 'Desktop name', title: 'raw first prompt', rollout_path: dupFile }),
    row(ARCH, { ageMs: 30_000, cwd, name: 'Archived chat', archived: 1 }),
    row(GUARD, { ageMs: 10 * 86_400_000, cwd, source: '{"subagent":{"other":"guardian"}}', thread_source: 'guardian_review', name: 'Guardian' }),
    row(HELPER, { ageMs: 10 * 86_400_000, cwd, thread_source: 'subagent', name: 'Helper' }),
    row(SPAWN, { ageMs: 30_000, cwd, source: `{"subagent":{"thread_spawn":{"parent_thread_id":"${DUP}","depth":1}}}`, thread_source: 'subagent', name: 'Spawned' }),
  ]);
  writeCatalog(older, OLDER_COLUMNS, [
    olderRow(DUP, { ageMs: 5 * 86_400_000, cwd: '/somewhere/else', title: 'raw first prompt' }),
    olderRow(CLI, { ageMs: 20 * 86_400_000, cwd, model: 'gpt-5.4', title: 'Fix the flaky test\nand then explain why' }),
  ]);
  // A stale index: a title for OLDCAT newer than the catalog row, and a title for DUP the desktop app has since replaced.
  const indexFile = path.join(fakeHome, '.codex', 'session_index.jsonl');
  const indexLine = (id, name, at) => fs.appendFileSync(indexFile, JSON.stringify({ id, thread_name: name, updated_at: new Date(at).toISOString() }) + '\n');
  indexLine(OLDCAT, 'Old index title', Date.now() - 86_400_000);
  indexLine(DUP, 'Old dup title', Date.now() - 10_000);
  const before = [digest(current), digest(older)];
  const codex = (st) => st.sessions.filter((x) => x.agent === 'codex');
  const renames = (H, id) => H.log().split('\n').filter((l) => l.includes(`codex:${id} renamed from the Codex index`)).length;

  let H = await startHub({ home });
  try {
    let st = await H.until((s) => codex(s).length >= 4, 8000);
    assert.deepEqual(codex(st).map((x) => x.id).sort(), [OLDCAT, FORK, DUP, CLI].map((id) => `codex:${id}`).sort(), 'archived and helper threads are not listed');
    const old = st.sessions.find((x) => x.id === `codex:${OLDCAT}`);
    assert.equal(old.name, 'Cleanup', 'the desktop name, not the stale index title or the raw prompt');
    assert.equal(old.nameSource, 'index'); assert.equal(old.status, 'ended'); assert.equal(old.endReason, 'inactive');
    assert.equal(old.cwd, cwd); assert.equal(old.model, 'gpt-5.5-codex'); assert.equal(old.modelSource, 'catalog'); assert.equal(old.originator, 'Codex Desktop');
    assert.equal(old.transcriptPath, undefined, 'no transcript path is invented for a missing rollout');
    const oldDetail = (await H.api(`/api/sessions/codex:${OLDCAT}`)).body;
    assert.ok(oldDetail.messages.some((m) => m.kind === 'event' && /no local transcript/.test(m.text)));
    assert.ok(!oldDetail.messages.some((m) => /transcript available/.test(m.text)));
    assert.ok(!JSON.stringify(oldDetail).includes('secret prompt text'), 'first user messages are not read');
    const fork = st.sessions.find((x) => x.id === `codex:${FORK}`);
    assert.equal(fork.helper, undefined, 'a user fork stays visible'); assert.equal(fork.name, 'Forked chat'); assert.equal(fork.transcriptPath, forkFile);
    const dup = st.sessions.find((x) => x.id === `codex:${DUP}`);
    assert.equal(dup.name, 'Desktop name'); assert.equal(dup.transcriptPath, dupFile); assert.equal(dup.cwd, cwd, 'the newer catalog row wins'); assert.equal(dup.status, 'idle');
    const cli = st.sessions.find((x) => x.id === `codex:${CLI}`);
    assert.equal(cli.name, 'Fix the flaky test', 'the first line of the catalog title when Codex has no name'); assert.equal(cli.model, 'gpt-5.4');
    assert.equal((await H.api(`/api/sessions/codex:${ARCH}`)).status, 404, 'archived: not even a hidden record');
    assert.equal((await H.api(`/api/sessions/codex:${GUARD}`)).status, 404, 'catalog-only helpers are not recorded');
    assert.equal((await H.api(`/api/sessions/codex:${HELPER}`)).status, 404);
    const spawn = (await H.api(`/api/sessions/codex:${SPAWN}`)).body;
    assert.equal(spawn.helper, true, 'the catalog marks a sub-agent whose rollout header does not'); assert.equal(spawn.parentThreadId, DUP);
    assert.match(H.log(), /discovered 5 codex thread/);
    // The registry pass (every 5 s) keeps the desktop name even when the index has a newer line with another title.
    indexLine(DUP, 'Newer stale index title', Date.now());
    await sleep(5500);
    st = (await H.api('/api/state')).body;
    assert.equal(st.sessions.find((x) => x.id === `codex:${DUP}`).name, 'Desktop name');
    assert.equal(st.sessions.find((x) => x.id === `codex:${OLDCAT}`).name, 'Cleanup');
    assert.equal(renames(H, DUP) + renames(H, OLDCAT), 0, H.log());
    // A hand-set name, and forgetting a discovered chat.
    assert.equal((await H.api(`/api/sessions/codex:${FORK}/name`, { name: 'My fork' })).status, 200);
    assert.equal((await H.api(`/api/sessions/codex:${CLI}`, {}, 'DELETE')).status, 200);
    // A catalog-only inactive chat can be bound to a run; the run waits for it to resume.
    await H.hook('claude', 'cat-impl', 'SessionStart', { source: 'startup', cwd });
    const bound = await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:cat-impl', b: `codex:${OLDCAT}` } });
    assert.equal(bound.status, 200, JSON.stringify(bound.body));
    assert.ok(bound.body.history.some((h) => h.event === 'bound-inactive' && h.sessionId === `codex:${OLDCAT}`));
    assert.equal((await H.api(`/api/sessions/codex:${OLDCAT}`)).body.status, 'ended', 'binding does not make it live');
    await H.api(`/api/runs/${bound.body.id}/stop`, {});
    await sleep(400); // store debounce
  } finally { await H.stop(); }

  // Renamed in the desktop app while the hub was down; the index still has the older title, with a newer timestamp.
  writeCatalog(current, CURRENT_COLUMNS, [row(OLDCAT, { ageMs: 60 * 86_400_000, cwd, model: 'gpt-5.5-codex', name: 'Cleanup v2', title: 'please clean up', rollout_path: missingRollout, originator: 'Codex Desktop' })]);
  indexLine(OLDCAT, 'Old index title', Date.now());
  const renamedCatalog = digest(current);
  H = await startHub({ home });
  try {
    let st = await H.until((s) => s.sessions.find((x) => x.id === `codex:${OLDCAT}`)?.name === 'Cleanup v2', 8000);
    assert.equal(st.sessions.find((x) => x.id === `codex:${FORK}`).name, 'My fork', 'a hand-set name is kept');
    assert.ok(!st.sessions.some((x) => x.id === `codex:${CLI}`), 'a forgotten chat is not rediscovered');
    await sleep(5500);
    assert.equal((await H.api(`/api/sessions/codex:${OLDCAT}`)).body.name, 'Cleanup v2', 'the stale index never flips it back');
    assert.equal(renames(H, OLDCAT), 1, H.log());
    // Resuming the chat: its hooks take over the same session.
    await H.hook('codex', OLDCAT, 'SessionStart', { source: 'resume', cwd });
    await H.hook('codex', OLDCAT, 'UserPromptSubmit', { prompt: 'continue the cleanup', cwd });
    st = (await H.api('/api/state')).body;
    assert.equal(st.sessions.filter((x) => x.id === `codex:${OLDCAT}`).length, 1);
    const live = st.sessions.find((x) => x.id === `codex:${OLDCAT}`);
    assert.equal(live.status, 'working'); assert.equal(live.hookSeen, true); assert.equal(live.name, 'Cleanup v2');
  } finally { await H.stop(); }
  assert.equal(digest(current), renamedCatalog, 'the hub never writes the catalog');
  assert.equal(digest(older), before[1]);
  for (const f of [current, older]) for (const ext of ['-wal', '-journal']) assert.ok(!fs.existsSync(f + ext), `${f}${ext}`);
  fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true });
});

test('an unreadable or incompatible catalog leaves rollout discovery working', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-bad-'));
  const fakeHome = path.join(home, 'HOME');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-bad-cwd-'));
  fs.mkdirSync(path.join(fakeHome, '.codex', 'sqlite'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.codex', 'state_5.sqlite'), 'not a database');
  writeCatalog(path.join(fakeHome, '.codex', 'sqlite', 'state_5.sqlite'), 'thread_id TEXT, title TEXT', []); // no id column
  writeRollout(fakeHome, RECENT, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'still found' });
  writeRollout(fakeHome, OLD, { cwd, originator: 'codex_exec', ageMs: 6 * 86_400_000, text: 'outside the window' });
  const H = await startHub({ home });
  try {
    const st = await H.until((s) => s.sessions.some((x) => x.id === `codex:${RECENT}`), 8000);
    assert.ok(st.sessions.find((x) => x.id === `codex:${RECENT}`).transcriptPath);
    assert.ok(!st.sessions.some((x) => x.id === `codex:${OLD}`), 'rollouts are only scanned for the last AGENTHUB_CODEX_DISCOVER_DAYS days');
    assert.doesNotMatch(H.log(), /codex discovery:/, 'no discovery error');
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('AGENTHUB_CODEX_DISCOVER_DAYS=0 switches catalog discovery off too', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-off-'));
  writeCatalog(path.join(home, 'HOME', '.codex', 'state_5.sqlite'), CURRENT_COLUMNS, [row('01a2adad-0000-7000-8000-000000000029', { ageMs: 60_000, cwd: home, name: 'Catalog chat' })]);
  const H = await startHub({ home, env: { AGENTHUB_CODEX_DISCOVER_DAYS: '0' } });
  try {
    await sleep(500);
    assert.equal((await H.api('/api/state')).body.sessions.filter((x) => x.agent === 'codex').length, 0);
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('catalog changes after discovery: archived chats are hidden (and shown again), catalog-only helpers are reconciled, hook models outrank the catalog', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-later-'));
  const fakeHome = path.join(home, 'HOME');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-later-cwd-'));
  const LATER = '01a3aaaa-0000-7000-8000-000000000031'; // discovered, then archived in Codex, then unarchived
  const LIVE = '01a3bbbb-0000-7000-8000-000000000032'; // archived while its hooks are live
  const HOOKHELP = '01a3cccc-0000-7000-8000-000000000033'; // known from hooks; only the catalog says it is a helper
  const PLAIN = '01a3dddd-0000-7000-8000-000000000034'; // source is the plain string "subagent", no thread_source
  const MODEL = '01a3eeee-0000-7000-8000-000000000035'; // the hook reports the catalog's model, then the catalog changes
  const catalog = path.join(fakeHome, '.codex', 'state_5.sqlite');
  writeCatalog(catalog, CURRENT_COLUMNS, [
    row(LATER, { ageMs: 30 * 86_400_000, cwd, name: 'Later archived' }),
    row(LIVE, { ageMs: 30 * 86_400_000, cwd, name: 'Live one' }),
    row(PLAIN, { ageMs: 86_400_000, cwd, source: 'subagent', thread_source: null, name: 'Plain helper' }),
    row(MODEL, { ageMs: 86_400_000, cwd, name: 'Model chat', model: 'gpt-5.5' }),
  ]);
  const visible = (st) => st.sessions.filter((x) => x.agent === 'codex').map((x) => x.id).sort();
  let H = await startHub({ home });
  try {
    await H.until((s) => s.sessions.some((x) => x.id === `codex:${MODEL}`), 8000);
    assert.equal((await H.api(`/api/sessions/codex:${PLAIN}`)).status, 404, 'a plain-string subagent source is a helper');
    await H.hook('codex', LIVE, 'SessionStart', { source: 'resume', cwd });
    await H.hook('codex', LIVE, 'UserPromptSubmit', { prompt: 'still going', cwd });
    await H.hook('codex', HOOKHELP, 'SessionStart', { source: 'startup', cwd });
    await H.hook('codex', MODEL, 'UserPromptSubmit', { prompt: 'hi', cwd, model: 'gpt-5.5' });
    const m = (await H.api(`/api/sessions/codex:${MODEL}`)).body;
    assert.equal(m.model, 'gpt-5.5'); assert.equal(m.modelSource, 'hook', 'a hook reporting the same model takes over from the catalog');
    assert.deepEqual(visible((await H.api('/api/state')).body), [LATER, LIVE, HOOKHELP, MODEL].map((id) => `codex:${id}`).sort());
    await sleep(400);
  } finally { await H.stop(); }

  writeCatalog(catalog, CURRENT_COLUMNS, [
    row(LATER, { ageMs: 30 * 86_400_000, cwd, name: 'Later archived', archived: 1 }),
    row(LIVE, { ageMs: 30 * 86_400_000, cwd, name: 'Live one', archived: 1 }),
    row(HOOKHELP, { ageMs: 60_000, cwd, source: 'vscode', thread_source: 'subagent', name: 'Catalog helper' }),
    row(MODEL, { ageMs: 86_400_000, cwd, name: 'Model chat', model: 'gpt-5.4-mini' }),
  ]);
  H = await startHub({ home });
  try {
    await H.until((s) => !s.sessions.some((x) => x.id === `codex:${LATER}`), 8000);
    const st = (await H.api('/api/state')).body;
    assert.deepEqual(visible(st), [LIVE, MODEL].map((id) => `codex:${id}`).sort(), 'archived and catalog-only helper sessions are hidden; the live one stays');
    const later = (await H.api(`/api/sessions/codex:${LATER}`)).body;
    assert.equal(later.codexArchived, true); assert.ok(later.messages.length > 0, 'history kept');
    assert.match(H.log(), new RegExp(`codex:${LATER} archived in Codex`));
    const help = (await H.api(`/api/sessions/codex:${HOOKHELP}`)).body;
    assert.equal(help.helper, true); assert.equal(help.helperKind, 'subagent sub-agent');
    const m = (await H.api(`/api/sessions/codex:${MODEL}`)).body;
    assert.equal(m.model, 'gpt-5.5', 'a later catalog model does not replace the hook model'); assert.equal(m.modelSource, 'hook');
    await sleep(400);
  } finally { await H.stop(); }

  // Still archived after another restart; unarchived in Codex → listed again.
  H = await startHub({ home });
  try {
    await sleep(300);
    assert.ok(!(await H.api('/api/state')).body.sessions.some((x) => x.id === `codex:${LATER}`), 'stays hidden across a restart');
  } finally { await H.stop(); }
  writeCatalog(catalog, CURRENT_COLUMNS, [row(LATER, { ageMs: 30 * 86_400_000, cwd, name: 'Later archived', archived: 0 })]);
  H = await startHub({ home });
  try {
    const st = await H.until((s) => s.sessions.some((x) => x.id === `codex:${LATER}`), 8000);
    assert.equal(st.sessions.filter((x) => x.id === `codex:${LATER}`).length, 1);
    assert.equal((await H.api(`/api/sessions/codex:${LATER}`)).body.codexArchived, undefined);
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('archival survives an unreadable catalog; a catalog user classification keeps a fork with a parent-only rollout header visible', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-fallback-'));
  const fakeHome = path.join(home, 'HOME');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-fallback-cwd-'));
  const ARCHIVED = '01a4aaaa-0000-7000-8000-000000000041'; // recent rollout, archived in the catalog
  const FORK = '01a4bbbb-0000-7000-8000-000000000042'; // rollout names a parent, no thread_source; the catalog says user
  const HOOKFORK = '01a4cccc-0000-7000-8000-000000000043'; // same, but its hooks reported it (with the rollout) before any catalog was read
  const PARENT = '01a4dddd-0000-7000-8000-000000000044';
  const catalog = path.join(fakeHome, '.codex', 'state_5.sqlite');
  const forkHeader = (file) => {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const meta = JSON.parse(lines[0]); Object.assign(meta.payload, { forked_from_id: PARENT, parent_thread_id: PARENT }); lines[0] = JSON.stringify(meta);
    fs.writeFileSync(file, lines.join('\n'));
  };
  writeRollout(fakeHome, ARCHIVED, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'archived later' });
  const forkFile = writeRollout(fakeHome, FORK, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'fork' }); forkHeader(forkFile);
  const hookForkFile = writeRollout(fakeHome, HOOKFORK, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'hooked fork' }); forkHeader(hookForkFile);
  const rows = (archived) => [
    row(ARCHIVED, { ageMs: 60_000, cwd, name: 'Archived chat', archived }),
    row(FORK, { ageMs: 60_000, cwd, name: 'My fork', rollout_path: forkFile }),
    row(HOOKFORK, { ageMs: 60_000, cwd, name: 'Hooked fork', rollout_path: hookForkFile }),
  ];
  const listed = async (H, id) => (await H.api('/api/state')).body.sessions.some((x) => x.id === `codex:${id}`);

  // Hooks first, no catalog read yet: the parent heuristic hides the hooked fork.
  let H = await startHub({ home, env: { AGENTHUB_CODEX_DISCOVER_DAYS: '0' } });
  try {
    await H.hook('codex', HOOKFORK, 'SessionStart', { source: 'startup', cwd, transcript_path: hookForkFile });
    assert.equal((await H.api(`/api/sessions/codex:${HOOKFORK}`)).body.helper, true);
    await sleep(400);
  } finally { await H.stop(); }

  writeCatalog(catalog, CURRENT_COLUMNS, rows(0));
  H = await startHub({ home });
  try {
    await H.until((s) => s.sessions.some((x) => x.id === `codex:${ARCHIVED}`) && s.sessions.some((x) => x.id === `codex:${HOOKFORK}`), 8000);
    const fork = (await H.api(`/api/sessions/codex:${FORK}`)).body;
    assert.ok(await listed(H, FORK), 'the catalog user classification outranks the parent-only header'); assert.equal(fork.helper, undefined);
    const hooked = (await H.api(`/api/sessions/codex:${HOOKFORK}`)).body;
    assert.equal(hooked.helper, undefined); assert.equal(hooked.catalogUser, true);
    assert.match(H.log(), new RegExp(`codex:${HOOKFORK} is a user thread in the Codex catalog`));
    await sleep(400);
  } finally { await H.stop(); }

  writeCatalog(catalog, CURRENT_COLUMNS, rows(1));
  H = await startHub({ home });
  try {
    await H.until((s) => !s.sessions.some((x) => x.id === `codex:${ARCHIVED}`), 8000);
    assert.ok(await listed(H, FORK) && await listed(H, HOOKFORK), 'forks stay listed after a restart (the header is re-read at load)');
    // A hook with the transcript path re-reads the header: still a user thread.
    await H.hook('codex', HOOKFORK, 'SessionStart', { source: 'resume', cwd, transcript_path: hookForkFile });
    assert.ok(await listed(H, HOOKFORK));
    await sleep(400);
  } finally { await H.stop(); }

  // The catalog becomes unreadable: the recent rollout still reports the thread, but that is no unarchive.
  fs.writeFileSync(catalog, 'not a database');
  H = await startHub({ home });
  try {
    await sleep(500);
    assert.ok(!(await listed(H, ARCHIVED)), 'still hidden while no catalog can say');
    assert.equal((await H.api(`/api/sessions/codex:${ARCHIVED}`)).body.codexArchived, true);
    assert.doesNotMatch(H.log(), new RegExp(`codex:${ARCHIVED} no longer archived`));
  } finally { await H.stop(); }

  // The catalog is readable again and reports it unarchived: listed again.
  fs.rmSync(catalog); writeCatalog(catalog, CURRENT_COLUMNS, rows(0));
  H = await startHub({ home });
  try {
    await H.until((s) => s.sessions.some((x) => x.id === `codex:${ARCHIVED}`), 8000);
    assert.equal((await H.api(`/api/sessions/codex:${ARCHIVED}`)).body.codexArchived, undefined);
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('a chat persisted as a thread_spawn helper is listed once Codex catalogs it as a user thread; real helpers stay hidden', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-promoted-'));
  const fakeHome = path.join(home, 'HOME');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-promoted-cwd-'));
  const PROMOTED = '01a5aaaa-0000-7000-8000-000000000051'; // old rollout with a thread_spawn header; the catalog now says user/vscode
  const SPAWNED = '01a5bbbb-0000-7000-8000-000000000052'; // same header; the catalog agrees it is a sub-agent
  const APPHELP = '01a5cccc-0000-7000-8000-000000000053'; // an app helper (prompt), catalogued as user
  const PARENT = '01a5dddd-0000-7000-8000-000000000054';
  const spawnSource = { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_nickname: 'Hypatia' } } };
  const promotedFile = writeRollout(fakeHome, PROMOTED, { cwd, originator: 'Codex Desktop', ageMs: 40 * 86_400_000, text: 'cleanup', source: spawnSource });
  const spawnedFile = writeRollout(fakeHome, SPAWNED, { cwd, originator: 'Codex Desktop', ageMs: 40 * 86_400_000, text: 'child', source: spawnSource });
  const listed = async (H, id) => (await H.api('/api/state')).body.sessions.some((x) => x.id === `codex:${id}`);

  // Recorded before the catalog existed (as an older hub did): helpers from their headers.
  let H = await startHub({ home, env: { AGENTHUB_CODEX_DISCOVER_DAYS: '0' } });
  try {
    for (const [id, file] of [[PROMOTED, promotedFile], [SPAWNED, spawnedFile]]) await H.hook('codex', id, 'SessionStart', { source: 'resume', cwd, transcript_path: file });
    await H.hook('codex', APPHELP, 'SessionStart', { source: 'startup', cwd });
    await H.hook('codex', APPHELP, 'UserPromptSubmit', { prompt: 'This is an app-generated request: suggest a next message', cwd });
    const legacy = (await H.api(`/api/sessions/codex:${PROMOTED}`)).body;
    assert.equal(legacy.helper, true); assert.equal(legacy.helperKind, 'thread_spawn sub-agent'); assert.equal(legacy.helperByParent, undefined);
    assert.equal((await H.api(`/api/sessions/codex:${APPHELP}`)).body.helperKind, 'app helper');
    await sleep(400);
  } finally { await H.stop(); }

  writeCatalog(path.join(fakeHome, '.codex', 'state_5.sqlite'), CURRENT_COLUMNS, [
    row(PROMOTED, { ageMs: 40 * 86_400_000, cwd, source: 'vscode', thread_source: 'user', name: 'Cleanup', rollout_path: promotedFile }),
    row(SPAWNED, { ageMs: 40 * 86_400_000, cwd, source: JSON.stringify(spawnSource), thread_source: 'subagent', name: 'Hypatia', rollout_path: spawnedFile }),
    row(APPHELP, { ageMs: 60_000, cwd, source: 'vscode', thread_source: 'user', name: 'Suggest next' }),
  ]);
  H = await startHub({ home });
  try {
    await H.until((s) => s.sessions.some((x) => x.id === `codex:${PROMOTED}`), 8000);
    const promoted = (await H.api(`/api/sessions/codex:${PROMOTED}`)).body;
    assert.equal(promoted.helper, undefined); assert.equal(promoted.helperKind, undefined); assert.equal(promoted.name, 'Cleanup'); assert.equal(promoted.transcriptPath, promotedFile);
    assert.ok(!(await listed(H, SPAWNED)), 'a sub-agent in the catalog stays hidden');
    assert.ok(!(await listed(H, APPHELP)), 'an app helper stays hidden');
    await sleep(400);
  } finally { await H.stop(); }

  // Restart (the header is re-read at load) and a hook carrying the transcript path (re-read again): still listed.
  H = await startHub({ home });
  try {
    await sleep(300);
    assert.ok(await listed(H, PROMOTED), 'listed straight after a restart');
    await H.hook('codex', PROMOTED, 'SessionStart', { source: 'resume', cwd, transcript_path: promotedFile });
    await H.hook('codex', PROMOTED, 'UserPromptSubmit', { prompt: 'go on', cwd, transcript_path: promotedFile });
    const st = (await H.api('/api/state')).body;
    assert.equal(st.sessions.filter((x) => x.id === `codex:${PROMOTED}`).length, 1);
    assert.equal(st.sessions.find((x) => x.id === `codex:${PROMOTED}`).status, 'working');
    assert.ok(!(await listed(H, SPAWNED)) && !(await listed(H, APPHELP)));
    assert.equal(H.log().split('\n').filter((l) => l.includes(`codex:${PROMOTED} is a user thread`)).length, 0, 'no flip-flop after the first correction');
    await sleep(400);
  } finally { await H.stop(); }

  // A recent chat with the same header: discovery itself (not only the load pass) sees the sub-agent header whenever no catalog row speaks.
  const RECENTP = '01a5eeee-0000-7000-8000-000000000055';
  const recentFile = writeRollout(fakeHome, RECENTP, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'recent promoted', source: spawnSource });
  const catalog = path.join(fakeHome, '.codex', 'state_5.sqlite');
  const recentRow = (thread_source, source) => row(RECENTP, { ageMs: 60_000, cwd, source, thread_source, name: 'Recent promoted', rollout_path: recentFile });
  writeCatalog(catalog, CURRENT_COLUMNS, [recentRow('user', 'vscode')]);
  H = await startHub({ home });
  try {
    await H.until((s) => s.sessions.some((x) => x.id === `codex:${RECENTP}`), 8000);
    await sleep(400);
  } finally { await H.stop(); }
  fs.writeFileSync(catalog, 'not a database'); // temporarily unreadable: only the rollout header is left
  H = await startHub({ home });
  try {
    await sleep(500);
    assert.ok(await listed(H, RECENTP), 'the last catalog user classification stands on the rollout fallback');
    assert.ok(await listed(H, PROMOTED));
    assert.equal((await H.api(`/api/sessions/codex:${RECENTP}`)).body.helper, undefined);
    await sleep(400);
  } finally { await H.stop(); }
  fs.rmSync(catalog); writeCatalog(catalog, CURRENT_COLUMNS, [recentRow('subagent', JSON.stringify(spawnSource))]); // Codex now says sub-agent
  H = await startHub({ home });
  try {
    await H.until((s) => !s.sessions.some((x) => x.id === `codex:${RECENTP}`), 8000);
    const r = (await H.api(`/api/sessions/codex:${RECENTP}`)).body;
    assert.equal(r.helper, true); assert.equal(r.helperKind, 'thread_spawn sub-agent'); assert.equal(r.catalogUser, undefined, 'a catalog reclassification wins');
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('catalog classification: a newer user row is not mixed with an older helper row, a row that does not say keeps the last one, an app helper stays hidden', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-class-'));
  const fakeHome = path.join(home, 'HOME');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-class-cwd-'));
  const DUPPROMO = '01a6aaaa-0000-7000-8000-000000000061'; // newer catalog: user; older catalog: thread_spawn sub-agent; no rollout
  const PARTIAL = '01a6bbbb-0000-7000-8000-000000000062'; // recent thread_spawn rollout; catalog user, then a schema without thread_source, then helper
  const APPFIRST = '01a6cccc-0000-7000-8000-000000000063'; // header marks it a sub-agent first, then the app-helper prompt arrives
  const PARENT = '01a6dddd-0000-7000-8000-000000000064';
  const spawnSource = { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } };
  const current = path.join(fakeHome, '.codex', 'state_5.sqlite');
  const older = path.join(fakeHome, '.codex', 'sqlite', 'state_5.sqlite');
  const partialFile = writeRollout(fakeHome, PARTIAL, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'partial', source: spawnSource });
  const appFile = writeRollout(fakeHome, APPFIRST, { cwd, originator: 'Codex Desktop', ageMs: 60_000, text: 'app', source: spawnSource });
  const listed = async (H, id) => (await H.api('/api/state')).body.sessions.some((x) => x.id === `codex:${id}`);

  let H = await startHub({ home, env: { AGENTHUB_CODEX_DISCOVER_DAYS: '0' } });
  try {
    await H.hook('codex', APPFIRST, 'SessionStart', { source: 'startup', cwd, transcript_path: appFile });
    assert.equal((await H.api(`/api/sessions/codex:${APPFIRST}`)).body.helperKind, 'thread_spawn sub-agent');
    await H.hook('codex', APPFIRST, 'UserPromptSubmit', { prompt: 'This is an app-generated request: suggest a next message', cwd, transcript_path: appFile });
    assert.equal((await H.api(`/api/sessions/codex:${APPFIRST}`)).body.appHelper, true, 'the prompt is recorded on an existing helper');
    await sleep(400);
  } finally { await H.stop(); }

  writeCatalog(current, CURRENT_COLUMNS, [
    row(DUPPROMO, { ageMs: 86_400_000, cwd, source: 'vscode', thread_source: 'user', name: 'Promoted' }),
    row(PARTIAL, { ageMs: 60_000, cwd, source: 'vscode', thread_source: 'user', name: 'Partial', rollout_path: partialFile }),
    row(APPFIRST, { ageMs: 60_000, cwd, source: 'vscode', thread_source: 'user', name: 'Suggest', rollout_path: appFile }),
  ]);
  writeCatalog(older, OLDER_COLUMNS, [olderRow(DUPPROMO, { ageMs: 30 * 86_400_000, cwd, source: JSON.stringify(spawnSource), thread_source: 'subagent' })]);
  H = await startHub({ home });
  try {
    await H.until((s) => s.sessions.some((x) => x.id === `codex:${DUPPROMO}`) && s.sessions.some((x) => x.id === `codex:${PARTIAL}`), 8000);
    assert.ok(await listed(H, DUPPROMO), 'the newer user row decides, not the older helper row');
    assert.equal((await H.api(`/api/sessions/codex:${DUPPROMO}`)).body.helper, undefined);
    assert.ok(await listed(H, PARTIAL));
    assert.ok(!(await listed(H, APPFIRST)), 'an app helper is not lifted by a catalog user row');
    await sleep(400);
  } finally { await H.stop(); }

  // A compatible catalog without classification columns: no contrary classification, the last one stands.
  fs.rmSync(current); fs.rmSync(older);
  writeCatalog(current, 'id TEXT PRIMARY KEY, rollout_path TEXT, updated_at INTEGER, source TEXT, archived INTEGER, name TEXT, cwd TEXT', [
    { id: PARTIAL, rollout_path: partialFile, updated_at: Math.floor(Date.now() / 1000), source: 'vscode', archived: 0, name: 'Partial', cwd },
  ]);
  H = await startHub({ home });
  try {
    await sleep(500);
    assert.ok(await listed(H, PARTIAL), 'a row without thread_source keeps the last user classification');
    assert.equal((await H.api(`/api/sessions/codex:${PARTIAL}`)).body.catalogUser, true);
    await sleep(400);
  } finally { await H.stop(); }

  // An explicit helper classification wins.
  fs.rmSync(current);
  writeCatalog(current, CURRENT_COLUMNS, [row(PARTIAL, { ageMs: 60_000, cwd, source: JSON.stringify(spawnSource), thread_source: 'subagent', name: 'Partial', rollout_path: partialFile })]);
  H = await startHub({ home });
  try {
    await H.until((s) => !s.sessions.some((x) => x.id === `codex:${PARTIAL}`), 8000);
    const p = (await H.api(`/api/sessions/codex:${PARTIAL}`)).body;
    assert.equal(p.helper, true); assert.equal(p.catalogUser, undefined);
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); }
});
