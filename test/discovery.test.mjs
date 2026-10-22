// Codex thread discovery from ~/.codex (rollouts + session index).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub, sleep } from './helpers.mjs';

const RECENT = '01a1aaaa-0000-7000-8000-000000000001';
const OLD = '01a1bbbb-0000-7000-8000-000000000002';
const two = (n) => String(n).padStart(2, '0');

function writeRollout(home, id, { cwd, originator, ageMs, text }) {
  const d = new Date(Date.now() - ageMs);
  const dir = path.join(home, '.codex', 'sessions', String(d.getFullYear()), two(d.getMonth() + 1), two(d.getDate()));
  fs.mkdirSync(dir, { recursive: true });
  const stamp = d.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(dir, `rollout-${stamp}-${id}.jsonl`);
  const ts = d.toISOString();
  const lines = [
    { timestamp: ts, type: 'session_meta', payload: { id, timestamp: ts, cwd, originator, cli_version: '0.163.0' } },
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
