// SQLite state, the state.json migration, the full message archive and the run transcript cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Db, MIGRATION_SQL, SCHEMA_VERSION } from '../../server/core/db.mjs';
import { startHub, sleep } from '../helpers.mjs';

const tmpHome = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `agenthub-${tag}-`));
const allPages = async (H, p) => {
  const items = []; let before = null;
  for (let i = 0; i < 50; i += 1) {
    const page = (await H.api(`${p}?limit=200${before ? `&before=${before}` : ''}`)).body;
    items.unshift(...page.items);
    if (!page.hasMore) return { items, total: page.total };
    before = page.items[0].id;
  }
  throw new Error('pagination did not end');
};

test('upgrading a v13 transcript preserves old rows and retains new prompt labels and phases on restart', async t => {
  const { ingestTranscript } = await import('../../server/transport/transcript.mjs');
  const dir = tmpHome('transcript-labels');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.db');
  const old = new DatabaseSync(file);
  try {
    old.exec('BEGIN');
    for (const sql of MIGRATION_SQL.slice(0, 13)) old.exec(sql);
    old.exec(`INSERT INTO transcript_entries (session_id, agent, run_id, source, dedup_key, captured_at, entry_role, kind, text, text_chars)
      VALUES ('codex:s', 'codex', 'r', 'transcript', 'pre-upgrade', 1, 'user', 'text', 'queued', 6);
      PRAGMA user_version=13; COMMIT`);
  } finally { old.close(); }
  const session = { id: 'codex:s', agent: 'codex', transcriptPath: path.join(dir, 'rollout.jsonl') };
  const msg = (role, text, phase) => JSON.stringify({ type: 'response_item', timestamp: new Date().toISOString(),
    payload: { type: 'message', role, content: [{ text }], phase } });
  fs.writeFileSync(session.transcriptPath, [
    msg('user', 'queued'), msg('developer', 'rules'), msg('assistant', 'working', 'commentary'), msg('assistant', 'done', 'final_answer'),
  ].join('\n') + '\n');
  const db = new Db(file);
  try {
    assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    db.bind('r', 'role', session.id, { at: Date.now() - 60000 });
    assert.equal(ingestTranscript(db, session, { provenance: text => text === 'queued' ? 'Queued delivery' : null }).added, 4);
    // The hub goes down after a cancelled prompt reaches the transcript, before its reply is flushed.
    fs.appendFileSync(session.transcriptPath, msg('user', 'cancelled') + '\n');
    ingestTranscript(db, session, { provenance: () => ({ label: 'Late queued delivery', lateQueued: true }) });
  } finally { db.close(); }
  const reopened = new Db(file);
  try {
    assert.equal(ingestTranscript(reopened, session).added, 0);
    const rows = reopened.transcript({ runId: 'r' }).items;
    assert.deepEqual(rows.map(e => [e.text, e.from, e.label, e.phase]), [
      ['queued', undefined, undefined, undefined], ['queued', 'hub', 'Queued delivery', undefined],
      ['rules', undefined, 'Developer instructions', undefined], ['working', undefined, undefined, 'commentary'],
      ['done', undefined, undefined, 'final_answer'],
    ]);
    assert.deepEqual(reopened.transcriptEntry(rows[1].id), rows[1]);
    // A user subsequently submits the same text without a delivery receipt. Keep that real turn.
    fs.appendFileSync(session.transcriptPath, [
      msg('assistant', 'obsolete'), msg('user', 'cancelled'), msg('assistant', 'current'),
    ].join('\n') + '\n');
    ingestTranscript(reopened, session);
    const tail = reopened.transcript({ runId: 'r' }).items.slice(rows.length);
    assert.deepEqual(tail.map(e => e.text), ['cancelled', 'current']);
    assert.equal(tail[0].from, undefined);
    assert.deepEqual(reopened.transcript({ sessionId: session.id }).items.slice(-4).map(e => e.runId), [null, null, 'r', 'r']);
    assert.deepEqual(reopened.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { reopened.close(); }
});

const V1_STATE = {
  version: 1,
  msgSeq: 2,
  sessions: {
    'claude:m1': { id: 'claude:m1', agent: 'claude', sessionId: 'm1', status: 'idle', cwd: null, createdAt: 1, lastEventAt: 2, turns: 1, toolCalls: 0, outbox: [], messages: [{ id: 1, ts: 1, kind: 'user', text: 'hello from v1' }, { id: 2, ts: 2, kind: 'assistant', text: 'answer from v1' }] },
    bad: 'not a session object',
  },
  runs: { r1: { id: 'r1', flowId: 'relay', status: 'done', outcome: 'done', createdAt: 1, endedAt: 2, bindings: { a: 'claude:m1' }, history: [], flow: { id: 'relay', name: 'Relay (old snapshot)', roles: { a: {}, b: {} }, steps: [{ id: 'x', role: 'a', terminal: true }] } } },
  alerts: [{ id: 'old1', ts: 1, level: 'info', title: 'an alert from v1', acked: false }],
  repos: [],
  pairs: {},
};

test('state.json is imported once into SQLite, kept as a backup, never imported twice; the run snapshot is immutable', async () => {
  const home = tmpHome('import');
  const hubDir = path.join(home, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const raw = JSON.stringify(V1_STATE);
  fs.writeFileSync(path.join(hubDir, 'state.json'), raw);
  let H = await startHub({ home });
  try {
    const st = (await H.api('/api/state')).body;
    assert.ok(st.sessions.some((s) => s.id === 'claude:m1'), 'session imported');
    assert.equal(st.runs.find((r) => r.id === 'r1')?.status, 'done', 'run imported');
    assert.equal((await H.api('/api/runs/r1')).body.flow.name, 'Relay (old snapshot)', 'with its own flow snapshot');
    assert.ok(st.alerts.some((a) => a.title === 'an alert from v1'), 'alerts imported');
    assert.ok(st.alerts.some((a) => a.level === 'warn' && /malformed/.test(a.detail)), 'the rejected entry is reported, not dropped silently');
    const msgs = (await H.api('/api/sessions/claude:m1/messages')).body;
    assert.deepEqual(msgs.items.map((m) => m.text), ['hello from v1', 'answer from v1']);
    assert.ok(!fs.existsSync(path.join(hubDir, 'state.json')), 'state.json moved away');
    const backups = fs.readdirSync(hubDir).filter((f) => /^state\.json\.imported-.*\.bak$/.test(f));
    assert.equal(backups.length, 1); assert.equal(fs.readFileSync(path.join(hubDir, backups[0]), 'utf8'), raw, 'backup is byte-identical');
    await H.hook('claude', 'm1', 'UserPromptSubmit', { prompt: 'after the import' });
    const after = (await H.api('/api/sessions/claude:m1/messages')).body;
    assert.ok(after.items.at(-1).id > 2, 'message ids continue after the imported ones');
    assert.equal(after.total, 3);
  } finally { await H.stop(); }
  // A crash between the import commit and the rename leaves the same file behind: it is not imported again.
  fs.writeFileSync(path.join(hubDir, 'state.json'), raw);
  H = await startHub({ home });
  try {
    assert.equal((await H.api('/api/sessions/claude:m1/messages')).body.total, 3, 'no duplicate messages');
    assert.match(H.log(), /was imported on/);
    assert.ok(!fs.existsSync(path.join(hubDir, 'state.json')));
  } finally { await H.stop(); }
  // A different state.json after the import (an older hub ran) is left alone and reported.
  fs.writeFileSync(path.join(hubDir, 'state.json'), '{"sessions": {');
  H = await startHub({ home });
  try {
    assert.equal(fs.readFileSync(path.join(hubDir, 'state.json'), 'utf8'), '{"sessions": {', 'left untouched');
    assert.match(H.log(), /NOT imported again/);
    assert.ok((await H.api('/api/state')).body.sessions.some((s) => s.id === 'claude:m1'), 'database state intact');
  } finally { await H.stop(); }
  const db = new DatabaseSync(path.join(hubDir, 'state.db'));
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION, 'current schema version recorded');
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.throws(() => db.prepare("UPDATE runs SET flow_snapshot = '{}' WHERE id = 'r1'").run(), /immutable/);
  } finally { db.close(); }
});

test('a corrupt state.json is never discarded: the hub starts, leaves the file, and raises an alert', async () => {
  const home = tmpHome('corrupt');
  fs.mkdirSync(path.join(home, 'hub'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hub', 'state.json'), '{"version":1,"sessions":{"claude:x":');
  const H = await startHub({ home });
  try {
    const st = (await H.api('/api/state')).body;
    assert.ok(st.alerts.some((a) => a.level === 'warn' && /not valid JSON/.test(a.detail)), 'alerted');
    assert.equal(fs.readFileSync(path.join(home, 'hub', 'state.json'), 'utf8'), '{"version":1,"sessions":{"claude:x":', 'file left as it was');
    await H.hook('claude', 'c1', 'SessionStart', { source: 'startup' });
    assert.equal((await H.api('/api/sessions/claude:c1')).status, 200, 'the hub works meanwhile');
  } finally { await H.stop(); }
});

test('more than 400 messages and messages over 40k chars are archived in full; the window stays bounded', async () => {
  const home = tmpHome('archive');
  let H = await startHub({ home });
  const sid = 'big-1';
  const long = `${'x'.repeat(60_000)}END`;
  try {
    await H.hook('claude', sid, 'SessionStart', { source: 'startup' });
    await H.hook('claude', sid, 'UserPromptSubmit', { prompt: 'first prompt' });
    for (let b = 0; b < 9; b += 1) await Promise.all(Array.from({ length: 50 }, (_, i) => H.hook('claude', sid, 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: `/f/${b * 50 + i}`, note: 'y'.repeat(100) }, tool_use_id: `t${b * 50 + i}` })));
    await H.hook('claude', sid, 'Stop', { last_assistant_message: long });
    const s = (await H.api(`/api/sessions/claude:${sid}`)).body;
    assert.ok(s.messages.length <= 400, `window bounded (${s.messages.length})`);
    assert.equal(s.archive.total, 453, 'start + prompt + 450 tools + reply archived');
    const last = s.messages.at(-1);
    assert.equal(last.kind, 'assistant'); assert.ok(last.text.length < long.length, 'clipped in the window'); assert.equal(last.fullChars, long.length);
    const all = await allPages(H, `/api/sessions/claude:${sid}/messages`);
    assert.equal(all.items.length, 453); assert.equal(new Set(all.items.map((m) => m.id)).size, 453, 'pages do not overlap');
    assert.ok(all.items.every((m, i) => i === 0 || m.id > all.items[i - 1].id), 'ascending');
    assert.ok(all.items.some((m) => m.kind === 'tool' && m.text === 'Read: /f/0'), 'the earliest tool call is still there');
    assert.match(all.items.find((m) => m.text === 'Read: /f/0').meta.input, /"note":"y{100}"/, 'with its full input');
    const full = (await H.api(`/api/messages/${last.id}`)).body;
    assert.equal(full.text, long); assert.equal(full.chars, long.length);
  } finally { await H.stop(); }
  H = await startHub({ home });
  try {
    const s = (await H.api(`/api/sessions/claude:${sid}`)).body;
    assert.ok(s.messages.length <= 400); assert.equal(s.archive.total, 453, 'archive survives restart');
    assert.equal(s.messages.at(-1).fullChars, long.length, 'the window is reloaded clipped, with the full length noted');
  } finally { await H.stop(); }
});

test('forgetting a session keeps its run archive; the archive survives a restart', async () => {
  const home = tmpHome('forget');
  let H = await startHub({ home });
  let runId;
  try {
    await H.hook('claude', 'fa', 'SessionStart', { source: 'startup' });
    await H.hook('claude', 'fb', 'SessionStart', { source: 'startup' });
    runId = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:fa', b: 'claude:fb' }, params: { maxMessages: 10 } })).body.id;
    // the run row is durable when POST /api/runs answers (the archive endpoints read it)
    assert.equal((await H.api(`/api/runs/${runId}/messages`)).status, 200);
    assert.equal((await H.api(`/api/runs/${runId}/transcript`)).status, 200);
    await H.hook('claude', 'fa', 'UserPromptSubmit', { prompt: 'prompt for A' });
    await H.hook('claude', 'fa', 'Stop', { last_assistant_message: 'answer from A' });
    await H.until((s) => s.sessions.find((x) => x.id === 'claude:fb')?.pendingCount >= 1);
    assert.equal((await H.api('/api/sessions/claude:fa', {}, 'DELETE')).status, 200);
    assert.equal((await H.api('/api/sessions/claude:fa')).status, 404, 'forgotten');
    assert.equal((await H.api(`/api/runs/${runId}`)).body.status, 'stopped');
    const page = (await H.api(`/api/runs/${runId}/messages`)).body;
    assert.ok(page.items.some((m) => m.sessionId === 'claude:fa' && m.text === 'answer from A' && m.role === 'a'), 'A\'s reply is in the run archive with its role');
    assert.ok(page.items.some((m) => m.sessionId === 'claude:fa' && m.text === 'prompt for A'));
    assert.ok(page.items.some((m) => m.sessionId === 'claude:fb' && /answer from A/.test(m.text) && m.direction === 'in'), 'the relayed delivery to B');
    assert.equal(page.sessions['claude:fa'].forgotten, true);
    const tr = (await H.api(`/api/runs/${runId}/transcript`)).body;
    assert.ok(tr.items.some((e) => e.source === 'stop-hook' && e.text === 'answer from A'), 'final output kept from the Stop hook (no transcript file)');
  } finally { await H.stop(); }
  H = await startHub({ home });
  try {
    assert.ok(!(await H.api('/api/state')).body.sessions.some((s) => s.id === 'claude:fa'), 'still forgotten after a restart');
    assert.ok((await H.api(`/api/runs/${runId}/messages`)).body.items.some((m) => m.text === 'answer from A'), 'archive survives the restart');
  } finally { await H.stop(); }
});

test('run transcript cache: cursor, dedup, final output that the Stop hook beat to the file, rotation and truncation', async () => {
  const H = await startHub();
  const file = path.join(H.tmp, 'cache-s.jsonl');
  const line = (role, text) => `${JSON.stringify({ type: role, timestamp: new Date().toISOString(), message: { role, content: [{ type: 'text', text }] } })}\n`;
  const tr = async (extra = '') => (await H.api(`/api/runs/${runId}/transcript?limit=500${extra}`)).body.items;
  let runId;
  try {
    await H.hook('claude', 'cs', 'SessionStart', { source: 'startup', transcript_path: file });
    await H.hook('claude', 'ct', 'SessionStart', { source: 'startup' });
    fs.writeFileSync(file, line('user', 'old history before the run'));
    await sleep(2200); // older than the run's start minus its 2 s grace
    runId = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:cs', b: 'claude:ct' }, params: { maxMessages: 20 } })).body.id;
    fs.appendFileSync(file, line('user', 'question one'));
    // The Stop hook arrives before the transcript has the final message.
    await H.hook('claude', 'cs', 'Stop', { last_assistant_message: 'final answer one', transcript_path: file });
    let items = await tr();
    assert.ok(items.some((e) => e.source === 'transcript' && e.text === 'question one'), 'entries after the bind are cached');
    assert.ok(!items.some((e) => e.text === 'old history before the run'), 'history from before the run is not');
    const stopEntry = items.find((e) => e.source === 'stop-hook' && e.text === 'final answer one');
    assert.ok(stopEntry && !stopEntry.matchedEntryId, 'final output kept from the Stop hook');
    assert.equal(stopEntry.role, 'a'); assert.equal(stopEntry.agent, 'claude'); assert.equal(stopEntry.sessionId, 'claude:cs');
    const seen = Math.max(...items.map((e) => e.id));
    fs.appendFileSync(file, line('assistant', 'final answer one')); // the late flush
    await sleep(2000); // the 1.5 s pass after the Stop reads it
    const fwd = (await H.api(`/api/runs/${runId}/transcript?after=${seen}`)).body;
    assert.ok(fwd.items.every((e) => e.id > seen) && fwd.items.some((e) => e.text === 'final answer one' && e.source === 'transcript'), 'after= pages forwards');
    assert.deepEqual(fwd.hidden, [stopEntry.id], 'and names the Stop copy that the new entry replaces');
    items = await tr();
    assert.equal(items.filter((e) => e.text === 'final answer one').length, 1, 'shown once: the transcript copy');
    assert.equal(items.find((e) => e.text === 'final answer one').source, 'transcript');
    assert.ok(items.find((e) => e.text === 'final answer one').file === file && Number.isInteger(items.find((e) => e.text === 'final answer one').pos), 'provenance: file and byte offset');
    const withMatched = await tr('&includeMatched=1');
    assert.ok(withMatched.find((e) => e.source === 'stop-hook' && e.text === 'final answer one').matchedEntryId, 'the Stop copy is linked to it');
    // more passes do not duplicate anything
    await H.hook('claude', 'cs', 'Stop', { last_assistant_message: 'final answer one', transcript_path: file, turn_id: 'again' });
    await sleep(200);
    assert.equal((await tr()).filter((e) => e.text === 'question one').length, 1, 'no duplicates after another pass');
    // rotation: the file is replaced (new inode) with the old lines plus a new one
    const old = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
    fs.writeFileSync(file, `${old}${line('assistant', 'after rotation')}`);
    await H.hook('claude', 'cs', 'Stop', { last_assistant_message: 'after rotation', transcript_path: file });
    items = await tr();
    assert.equal(items.filter((e) => e.text === 'question one').length, 1, 'old lines are not cached twice after a rotation');
    assert.equal(items.filter((e) => e.text === 'after rotation').length, 1, 'the new line is, and the Stop copy matched it at once');
    assert.match(H.log(), /replaced or truncated/);
    // truncation: shorter than the cursor
    fs.writeFileSync(file, line('assistant', 'after truncation'));
    await H.hook('claude', 'cs', 'Stop', { last_assistant_message: 'after truncation', transcript_path: file });
    items = await tr();
    assert.equal(items.filter((e) => e.text === 'after truncation').length, 1);
    await H.api(`/api/runs/${runId}/stop`, {});
  } finally { await H.stop(); }
});

// ---------------------------------------------------------------- failure injection and repair

test('Db.persist: a rolled-back flush leaves nothing marked as written; the retry writes the rows', async () => {
  const { Db } = await import('../../server/core/db.mjs');
  const file = path.join(tmpHome('rollback'), 'state.db');
  const db = new Db(file);
  try {
    const state = {
      sessions: { 'claude:r1': { id: 'claude:r1', agent: 'claude', sessionId: 'r1', status: 'idle', createdAt: 1, lastEventAt: 1, messages: [] } },
      runs: { rr1: { id: 'rr1', flowId: 'relay', status: 'running', createdAt: 1, endedAt: null, flow: { id: 'relay' }, bindings: {} } },
      alerts: [{ id: 'a1', ts: 1, title: 'x' }], repos: ['/r'], digest: null, msgSeq: 5, messageUpdates: new Map(),
    };
    db.db.exec("CREATE TRIGGER fail_runs BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT, 'injected failure'); END;");
    assert.throws(() => db.persist(state), /injected failure/);
    db.db.exec('DROP TRIGGER fail_runs');
    db.persist(state);
    const c = (t) => db.db.prepare(`SELECT count(*) AS c FROM ${t}`).get().c;
    assert.equal(c('sessions'), 1, 'the session is written by the retry');
    assert.equal(c('runs'), 1); assert.equal(c('alerts'), 1);
    assert.equal(db.getMeta('msgSeq'), 5); assert.deepEqual(db.getMeta('repos'), ['/r']);
    // a rolled-back saveRun inside a transaction is not cached either
    const run2 = { id: 'rr2', flowId: 'relay', status: 'running', createdAt: 2, endedAt: null, flow: { id: 'relay' }, bindings: {} };
    assert.throws(() => db.tx(() => { db.saveRun(run2); throw new Error('later step failed'); }), /later step failed/);
    db.persist({ ...state, runs: { ...state.runs, rr2: run2 } });
    assert.equal(c('runs'), 2, 'the run whose first write rolled back is written by the flush');
  } finally { db.close(); }
});

test('a state.json repaired after the hub ran without it is imported in full: conflicting message ids are renumbered, nothing dropped', async () => {
  const home = tmpHome('repair');
  const hubDir = path.join(home, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(path.join(hubDir, 'state.json'), '{"version":1,"sessions":{"claude:m1":');
  let H = await startHub({ home });
  try {
    await H.hook('claude', 'new1', 'SessionStart', { source: 'startup' });
    await H.hook('claude', 'new1', 'UserPromptSubmit', { prompt: 'written while state.json was broken' });
    const ids = (await H.api('/api/sessions/claude:new1/messages')).body.items.map((m) => m.id);
    assert.ok(ids.includes(1), 'the fresh hub used message id 1 (which the old file also uses)');
  } finally { await H.stop(); }
  fs.writeFileSync(path.join(hubDir, 'state.json'), JSON.stringify(V1_STATE)); // repaired
  H = await startHub({ home });
  try {
    const old = (await H.api('/api/sessions/claude:m1/messages')).body;
    assert.deepEqual(old.items.map((m) => m.text), ['hello from v1', 'answer from v1'], 'both legacy messages imported');
    assert.deepEqual(old.items.map((m) => m.meta?.importedId), [1, 2], 'both ids were taken by the fresh hub: renumbered, the old id kept');
    const mine = (await H.api('/api/sessions/claude:new1/messages')).body;
    assert.deepEqual(mine.items.map((m) => m.text), ['session start (startup)', 'written while state.json was broken'], 'messages recorded meanwhile are untouched');
    assert.match(H.log(), /renumbered/);
    await H.hook('claude', 'new1', 'Stop', { last_assistant_message: 'after the import' });
    const all = [...old.items, ...(await H.api('/api/sessions/claude:new1/messages')).body.items].map((m) => m.id);
    assert.equal(new Set(all).size, all.length, 'no id is used twice');
  } finally { await H.stop(); }
});

test('archive writes that fail are queued and retried, not dropped; the failure is visible', async () => {
  const home = tmpHome('archfail');
  const H = await startHub({ home });
  let db;
  try {
    await H.hook('claude', 'af', 'SessionStart', { source: 'startup' });
    db = new DatabaseSync(path.join(home, 'hub', 'state.db'));
    db.exec("PRAGMA busy_timeout = 5000; CREATE TRIGGER fail_msgs BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk says no'); END;");
    for (let i = 0; i < 5; i += 1) await H.hook('claude', 'af', 'UserPromptSubmit', { prompt: `prompt ${i} ${'z'.repeat(i * 1000)}` });
    let st = (await H.api('/api/state')).body;
    assert.equal(st.hub.archivePending, 5, 'five messages wait in memory');
    assert.ok(st.alerts.some((a) => a.title === 'Message archive writes are failing' && /disk says no/.test(a.detail)), 'alerted');
    assert.equal((await H.api('/api/sessions/claude:af/messages')).body.total, 1, 'not in the archive yet');
    db.exec('DROP TRIGGER fail_msgs');
    st = await H.until((x) => x.hub.archivePending === 0, 6000);
    assert.equal(st.hub.archivePending, 0, 'the retry wrote them');
    const page = (await H.api('/api/sessions/claude:af/messages')).body;
    assert.equal(page.total, 6);
    assert.equal(page.items.at(-1).text, `prompt 4 ${'z'.repeat(4000)}`, 'in full and in order');
    assert.match(H.log(), /archive writes work again/);
  } finally { db?.close(); await H.stop(); }
});

test('transcript cache keeps oversized entries whole, steps over lines too large to cache, and never stalls', async () => {
  const { Db } = await import('../../server/core/db.mjs');
  const { ingestTranscript } = await import('../../server/transport/transcript.mjs');
  const dir = tmpHome('bigtr');
  const db = new Db(path.join(dir, 'state.db'));
  const file = path.join(dir, 't.jsonl');
  const ts = new Date().toISOString();
  const line = (type, content) => `${JSON.stringify({ type, timestamp: ts, message: { role: type, content } })}\n`;
  const session = { id: 'claude:big', agent: 'claude', transcriptPath: file };
  const opts = { chunkBytes: 64 * 1024, maxLineBytes: 1024 * 1024 };
  try {
    db.bind('rb', 'implementer', 'claude:big', { at: Date.now() - 60_000 });
    const bigText = `${'a'.repeat(300_000)}TAIL`;           // longer than a read chunk and the old 200k cap
    const bigResult = `${'r'.repeat(150_000)}RESULT-END`;   // the old cap was 20k
    fs.writeFileSync(file, line('user', [{ type: 'text', text: 'small first' }])
      + line('assistant', [{ type: 'text', text: bigText }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }])
      + line('user', [{ type: 'tool_result', content: bigResult }])
      + line('assistant', [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }])  // over maxLineBytes: skipped, noted
      + line('assistant', [{ type: 'text', text: 'after the huge line' }]));
    const r = ingestTranscript(db, session, opts);
    assert.ok(!r.more, 'one call copies everything (several bounded passes)');
    const items = db.transcript({ runId: 'rb', limit: 500 }).items;
    assert.equal(items.find((e) => e.text.endsWith('TAIL'))?.text, bigText, 'long text kept in full');
    assert.equal(items.find((e) => e.kind === 'tool_result')?.text, bigResult, 'tool result kept in full');
    assert.ok(items.some((e) => e.kind === 'tool_use' && e.tool === 'Bash' && /npm test/.test(e.text)));
    assert.ok(items.some((e) => e.kind === 'event' && /was not cached/.test(e.text) && Number.isInteger(e.pos)), 'the skipped line is recorded with its offset');
    assert.equal(items.at(-1).text, 'after the huge line', 'the cursor moved past it');
    const it = items.find((e) => e.kind === 'tool_result');
    assert.equal(it.sessionId, 'claude:big'); assert.equal(it.agent, 'claude'); assert.equal(it.role, 'implementer'); assert.equal(it.file, file); assert.ok(it.ts && it.capturedAt);
    const n = items.length;
    // a partial line at EOF waits; repeated calls add nothing and do not stall
    fs.appendFileSync(file, line('assistant', [{ type: 'text', text: 'y'.repeat(200_000) }]).slice(0, 100_000));
    for (let i = 0; i < 3; i += 1) assert.equal(ingestTranscript(db, session, opts).added, 0);
    assert.equal(db.transcript({ runId: 'rb', limit: 500 }).items.length, n, 'no duplicates');
  } finally { db.close(); }
});

test('transcript entries go to the run/role whose binding interval holds them; Stop copies match per run and turn', async () => {
  const { Db } = await import('../../server/core/db.mjs');
  const { ingestTranscript, recordStopEntry } = await import('../../server/transport/transcript.mjs');
  const dir = tmpHome('attr');
  const db = new Db(path.join(dir, 'state.db'));
  const file = path.join(dir, 't.jsonl');
  const session = { id: 'claude:sh', agent: 'claude', transcriptPath: file };
  const T = Date.now() - 600_000;
  const at = (ms) => new Date(T + ms).toISOString();
  const line = (ms, type, text) => `${JSON.stringify({ type, timestamp: at(ms), message: { role: type, content: [{ type: 'text', text }] } })}\n`;
  try {
    // run A: role a from 0 to 100 s; run B: role a from 200 s, swapped to role b at 300 s, still bound
    db.bind('A', 'a', 'claude:sh', { at: T }); db.unbind('A', 'claude:sh', T + 100_000);
    db.bind('B', 'a', 'claude:sh', { at: T + 200_000 }); db.unbindRole('B', 'a', T + 300_000); db.bind('B', 'b', 'claude:sh', { at: T + 300_000 });
    // turn 1 in A ends with "APPROVED"; the Stop copy is recorded before the transcript has it
    recordStopEntry(db, session, { messageId: 1, text: 'APPROVED', runId: 'A', role: 'a' });
    db.db.prepare("UPDATE transcript_entries SET ts = ? WHERE dedup_key = 'stop:1'").run(T + 50_000);
    fs.writeFileSync(file, line(10_000, 'user', 'task A') + line(49_000, 'assistant', 'APPROVED'));
    ingestTranscript(db, session);
    // A has ended; B starts; while a delayed pass "for A" runs, B's text appears
    fs.appendFileSync(file, line(150_000, 'assistant', 'between runs') + line(210_000, 'user', 'task B') + line(250_000, 'assistant', 'APPROVED'));
    recordStopEntry(db, session, { messageId: 2, text: 'APPROVED', runId: 'B', role: 'a' });
    db.db.prepare("UPDATE transcript_entries SET ts = ? WHERE dedup_key = 'stop:2'").run(T + 251_000);
    ingestTranscript(db, session); // e.g. A's 10 s timer: attribution does not depend on who asked
    fs.appendFileSync(file, line(310_000, 'assistant', 'after the swap'));
    recordStopEntry(db, session, { messageId: 3, text: 'APPROVED', runId: 'B', role: 'b' }); // the same reply again, next turn, not flushed yet
    db.db.prepare("UPDATE transcript_entries SET ts = ? WHERE dedup_key = 'stop:3'").run(T + 320_000);
    ingestTranscript(db, session);
    const A = db.transcript({ runId: 'A', limit: 500 }).items; const B = db.transcript({ runId: 'B', limit: 500 }).items;
    assert.deepEqual(A.map((e) => e.text), ['task A', 'APPROVED'], "A keeps only its own entries (its Stop copy matched A's transcript line)");
    assert.equal(A.find((e) => e.text === 'APPROVED').source, 'transcript');
    assert.ok(!B.some((e) => e.text === 'task A') && !A.some((e) => e.text === 'task B'), 'nothing crosses runs');
    assert.ok(![...A, ...B].some((e) => e.text === 'between runs'), 'text written while in no run is not cached');
    assert.deepEqual(B.map((e) => [e.text, e.role, e.source]), [['task B', 'a', 'transcript'], ['APPROVED', 'a', 'transcript'], ['APPROVED', 'b', 'stop-hook'], ['after the swap', 'b', 'transcript']],
      "B's own APPROVED matched B's line (not A's); the next turn's identical reply stays visible from its Stop copy; the swap changed the role");
    // once the second APPROVED is flushed it takes over that turn's Stop copy
    fs.appendFileSync(file, line(319_000, 'assistant', 'APPROVED'));
    ingestTranscript(db, session);
    const B2 = db.transcript({ runId: 'B', limit: 500 }).items;
    assert.deepEqual(B2.filter((e) => e.text === 'APPROVED').map((e) => e.source), ['transcript', 'transcript']);
    // paging forwards with after= (what the UI refresh uses)
    const first = db.transcript({ runId: 'B', limit: 2, after: 0 });
    assert.equal(first.items.length, 2); assert.ok(first.hasMore);
    const rest = db.transcript({ runId: 'B', limit: 500, after: first.items.at(-1).id });
    assert.deepEqual([...first.items, ...rest.items].map((e) => e.id), B2.map((e) => e.id));
  } finally { db.close(); }
});

test('codex transcript: the response_item/event_msg twin of a message is collapsed, identical tool results of different calls are not', async () => {
  const { Db } = await import('../../server/core/db.mjs');
  const { ingestTranscript, readTranscript } = await import('../../server/transport/transcript.mjs');
  const dir = tmpHome('codextwin');
  const db = new Db(path.join(dir, 'state.db'));
  const file = path.join(dir, 'rollout.jsonl');
  const ts = new Date().toISOString();
  const rec = (type, payload) => `${JSON.stringify({ timestamp: ts, type, payload })}\n`;
  const session = { id: 'codex:tw', agent: 'codex', transcriptPath: file };
  try {
    db.bind('rt', 'reviewer', 'codex:tw', { at: Date.now() - 60_000 });
    fs.writeFileSync(file,
      rec('response_item', { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{"cmd":"make a"}' })
      + rec('response_item', { type: 'function_call_output', call_id: 'c1', output: 'success' })
      + rec('response_item', { type: 'function_call', name: 'shell', call_id: 'c2', arguments: '{"cmd":"make a"}' })
      + rec('response_item', { type: 'function_call_output', call_id: 'c2', output: 'success' })
      + rec('response_item', { type: 'function_call_output', call_id: 'c3', output: 'success' })
      + rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }));
    ingestTranscript(db, session);
    // the event_msg twin of "done" arrives in the next pass; then a genuinely repeated reply (same record type)
    const later = (type, payload) => `${JSON.stringify({ timestamp: new Date(Date.parse(ts) + 5000).toISOString(), type, payload })}\n`;
    fs.appendFileSync(file, rec('event_msg', { type: 'agent_message', message: 'done' }) + later('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }));
    ingestTranscript(db, session);
    const items = db.transcript({ runId: 'rt', limit: 500 }).items;
    assert.equal(items.filter((e) => e.kind === 'tool_result' && e.text === 'success').length, 3, 'three calls, three results');
    assert.equal(items.filter((e) => e.kind === 'tool_use').length, 2, 'two identical calls, both kept');
    assert.equal(items.filter((e) => e.kind === 'text' && e.text === 'done').length, 2, 'the twin collapsed (across passes); the later repeat kept');
    const view = readTranscript(session).entries;
    assert.equal(view.filter((e) => e.kind === 'tool_result').length, 3, 'the live drawer keeps them too');
    assert.equal(view.filter((e) => e.text === 'done').length, 2);
  } finally { db.close(); }
});
