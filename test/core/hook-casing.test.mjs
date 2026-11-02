import { startCodeHub as startHub } from '../code-fixture.mjs';
// Hook event names are matched case-insensitively (some senders spell them `sessionEnd`); the hub keeps
// the spelling it was sent, answers with canonical hookEventName values, and repairs sessions that an
// older hub left idle after a camelCase SessionEnd.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sleep } from '../helpers.mjs';

const session = async (H, id) => (await H.api(`/api/sessions/${id}`)).body;
const waitFor = async (pred, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await pred()) return true; await sleep(50); } return !!(await pred()); };
const openHook = (H, agent, body) => {
  const b = JSON.stringify(body);
  const s = net.connect(H.port, '127.0.0.1', () => s.write(`POST /hook/${agent} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`));
  let d = '';
  s.on('data', (c) => { d += c; }); s.on('error', () => {});
  return { socket: s, response: () => d };
};

test('hook events dispatch in any casing; the sent spelling is kept, responses stay canonical', async () => {
  const H = await startHub();
  try {
    // sessionEnd as the very first event ends the session as of that event
    await H.hook('claude', 'hc-first', 'sessionEnd', { reason: 'prompt_input_exit' });
    let s = await session(H, 'claude:hc-first');
    assert.equal(s.status, 'ended'); assert.equal(s.endReason, 'prompt_input_exit'); assert.equal(s.lastEvent, 'sessionEnd');
    assert.ok(s.endedAt >= s.lastEventAt && s.endedAt <= Date.now(), 'ended while handling the event');
    assert.equal(s.messages.at(-1).text, 'session end (prompt_input_exit)');

    const id = 'claude:hc-1';
    await H.hook('claude', 'hc-1', 'SESSIONSTART', { source: 'startup' });
    assert.equal((await session(H, id)).status, 'idle');
    await H.api(`/api/sessions/${id}/send`, { text: 'queued note' });
    let r = await H.hook('claude', 'hc-1', 'userPromptSubmit', { prompt: 'go' });
    assert.equal(r.body.hookSpecificOutput.hookEventName, 'UserPromptSubmit', 'protocol name stays canonical');
    assert.match(r.body.hookSpecificOutput.additionalContext, /queued note/);
    s = await session(H, id); assert.equal(s.status, 'working'); assert.equal(s.turns, 1); assert.equal(s.lastEvent, 'userPromptSubmit');
    await H.hook('claude', 'hc-1', 'postToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 't1' });
    s = await session(H, id); assert.equal(s.toolCalls, 1); assert.equal(s.messages.at(-1).text, 'Bash: ls');
    // a duplicate in another casing is still a duplicate; repeated notifications are not
    await H.hook('claude', 'hc-1', 'Stop', { last_assistant_message: 'done' });
    await H.hook('claude', 'hc-1', 'STOP', { last_assistant_message: 'done' });
    await H.hook('claude', 'hc-1', 'Notification', { notification_type: 'idle_prompt', message: 'nudge' });
    await H.hook('claude', 'hc-1', 'notification', { notification_type: 'idle_prompt', message: 'nudge' });
    s = await session(H, id);
    assert.equal(s.status, 'idle'); assert.equal(s.duplicates, 1);
    assert.equal(s.messages.filter((m) => m.kind === 'assistant').length, 1);
    assert.equal(s.messages.filter((m) => m.text === 'idle_prompt: nudge').length, 2);
    await H.hook('claude', 'hc-1', 'subagentStart', { agent_type: 'Explore' });
    assert.equal((await session(H, id)).messages.at(-1).text, 'subagentStart (Explore)', 'known events keep their sent spelling in the window');
    // ends, revives, ends again — mixed casing throughout
    await H.hook('claude', 'hc-1', 'sessionEnd', {});
    s = await session(H, id); assert.equal(s.status, 'ended'); assert.equal(s.endReason, 'other');
    assert.ok(s.endedAt >= s.lastEventAt && s.endedAt <= Date.now(), 'ended while handling the event');
    await H.hook('claude', 'hc-1', 'userpromptsubmit', { prompt: 'again' });
    s = await session(H, id); assert.equal(s.status, 'working'); assert.equal(s.endedAt, null); assert.equal(s.endReason, null);
    await H.hook('claude', 'hc-1', 'SeSsIoNeNd', { reason: 'logout' });
    s = await session(H, id); assert.equal(s.status, 'ended'); assert.equal(s.endReason, 'logout'); assert.equal(s.lastEvent, 'SeSsIoNeNd');

    // a camelCase end releases a waiting mailbox poller
    await H.hook('claude', 'hc-mb', 'SessionStart', { source: 'startup' });
    const poll = fetch(`${H.base}/mailbox/claude:hc-mb?wait=5000`).then((x) => x.status);
    await sleep(150);
    await H.hook('claude', 'hc-mb', 'sessionEnd', { reason: 'other' });
    assert.equal(await poll, 410);

    // an end event never claims a launch, even one carrying the startup token
    const run = (await H.api('/api/runs', { flowId: 'review-only', launch: { reviewer: { provider: 'codex-app', cwd: H.repo } } })).body;
    const prompt = decodeURIComponent(run.launch.reviewer.url.split('&prompt=')[1]);
    await H.hook('codex', 'hc-l', 'sessionEnd', { prompt });
    let R = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R.launch.reviewer.state, 'awaiting-user'); assert.equal((await session(H, 'codex:hc-l')).launch ?? null, null);
    await H.hook('codex', 'hc-l', 'userPromptSubmit', { prompt });
    R = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R.launch.reviewer.state, 'registered', 'any other casing still claims');
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); }
});

test('a held Stop hook is released by a new prompt in another casing', async () => {
  const H = await startHub();
  try {
    const A = 'hh-a', B = 'hh-b';
    await H.hook('claude', A, 'SessionStart', { source: 'startup' }); await H.hook('codex', B, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: `claude:${A}`, b: `codex:${B}` }, params: { task: 't' }, hold: true })).body;
    await H.hook('claude', A, 'UserPromptSubmit', { prompt: 'go' });
    const h = openHook(H, 'claude', { session_id: A, cwd: H.tmp, hook_event_name: 'stop', last_assistant_message: 'ping 1' });
    const st = await H.until((s) => s.sessions.find((x) => x.id === `claude:${A}`)?.held, 4000);
    assert.ok(st.sessions.find((x) => x.id === `claude:${A}`)?.held, 'a lower-case stop is held like Stop');
    assert.equal(h.response(), '', 'not answered yet');
    await H.hook('claude', A, 'USERPROMPTSUBMIT', { prompt: 'typed meanwhile' });
    assert.ok(await waitFor(() => /HTTP\/1\.1 200/.test(h.response())), 'the held hook was answered');
    assert.equal((await session(H, `claude:${A}`)).held, false);
    h.socket.destroy();
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); }
});

test('startup ends sessions an older hub left idle after a camelCase SessionEnd, and nothing else', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-casing-'));
  let H = await startHub({ home });
  const ids = { bug: 'claude:rp-bug', reason: 'claude:rp-reason', resumed: 'claude:rp-resumed', ended: 'claude:rp-ended' };
  let before;
  try {
    for (const id of Object.values(ids)) await H.hook('claude', id.slice(7), 'SessionStart', { source: 'startup' });
    await H.hook('claude', 'rp-bug', 'sessionEnd', {});
    await H.hook('claude', 'rp-reason', 'sessionEnd', { reason: 'prompt_input_exit' });
    await H.hook('claude', 'rp-resumed', 'sessionEnd', {});
    await H.hook('claude', 'rp-resumed', 'UserPromptSubmit', { prompt: 'back' });
    await H.hook('claude', 'rp-ended', 'SESSIONEND', { reason: 'logout' });
    before = {};
    for (const id of Object.values(ids)) before[id] = { s: await session(H, id), archive: (await H.api(`/api/sessions/${id}/messages`)).body.items };
  } finally { await H.stop(); }
  // What the older hub stored: the event recorded, the session left idle with no end time (and no reason, unless set elsewhere).
  const T = Date.now() - 3_600_000;
  const db = new DatabaseSync(path.join(home, 'hub', 'state.db'));
  for (const [id, endReason] of [[ids.bug, undefined], [ids.reason, 'prompt_input_exit']]) {
    const data = JSON.parse(db.prepare('SELECT data FROM sessions WHERE id = ?').get(id).data);
    Object.assign(data, { status: 'idle', endedAt: null, lastEventAt: T, statusAt: T }); delete data.endReason;
    if (endReason) data.endReason = endReason;
    db.prepare('UPDATE sessions SET status = ?, last_event_at = ?, data = ? WHERE id = ?').run('idle', T, JSON.stringify(data), id);
  }
  db.close();
  H = await startHub({ home });
  try {
    const after = {};
    for (const id of Object.values(ids)) after[id] = { s: await session(H, id), archive: (await H.api(`/api/sessions/${id}/messages`)).body.items };
    for (const [id, reason] of [[ids.bug, 'other'], [ids.reason, 'prompt_input_exit']]) {
      const s = after[id].s;
      assert.equal(s.status, 'ended', id); assert.equal(s.endedAt, T, 'ended as of the stored event, not the restart');
      assert.equal(s.lastEventAt, T); assert.equal(s.lastEvent, 'sessionEnd'); assert.equal(s.endReason, reason);
    }
    assert.equal(after[ids.resumed].s.status, 'working', 'a session resumed after its end is left alone');
    assert.equal(after[ids.resumed].s.endedAt, null);
    for (const k of ['status', 'endedAt', 'endReason', 'lastEvent', 'lastEventAt']) assert.deepEqual(after[ids.ended].s[k], before[ids.ended].s[k], `already ended: ${k} unchanged`);
    for (const id of Object.values(ids)) assert.deepEqual(after[id].archive, before[id].archive, `${id}: archive untouched`);
  } finally { await H.stop(); }
  const row = new DatabaseSync(path.join(home, 'hub', 'state.db')).prepare('SELECT status, data FROM sessions WHERE id = ?').get(ids.bug);
  assert.equal(row.status, 'ended'); assert.equal(JSON.parse(row.data).endedAt, T, 'the repair is persisted');
});
