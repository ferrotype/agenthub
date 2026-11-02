import { startCodeHub as startHub } from '../code-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { } from '../helpers.mjs';

test('state survives restart; running runs keep going; token auth', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-restart-'));
  let H = await startHub({ home, env: { AGENTHUB_HOLD_SECONDS: '1' } });
  try {
  await H.hook('claude', 'p1', 'SessionStart', { source: 'startup' }); await H.hook('codex', 'p2', 'SessionStart', { source: 'startup' });
  const run = (await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:p1', b: 'codex:p2' }, params: { task: 'T' } })).body;
  await H.hook('claude', 'p1', 'UserPromptSubmit', { prompt: 'go' });
  await H.hook('claude', 'p1', 'Stop', { last_assistant_message: 'line 1' }); // no hold by default
  await H.until((s) => s.runs.find((r) => r.id === run.id)?.step === 'b-turn'); // routing finishes after the hook was answered
  await H.stop();
  H = await startHub({ home, env: { AGENTHUB_HOLD_SECONDS: '1' } });
  const st = (await H.api('/api/state')).body;
  const p1 = st.sessions.find((s) => s.id === 'claude:p1');
  assert.ok(p1 && !p1.held, 'nothing is held after a restart');
  assert.equal(p1.status, 'waiting', 'but the run still expects the partner, so p1 shows as waiting');
  const R = st.runs.find((r) => r.id === run.id);
  assert.equal(R.status, 'running', 'a run with an expectation keeps running across restarts');
  assert.equal(R.step, 'b-turn');
  assert.ok(fs.existsSync(path.join(home, 'hub', 'state.db')) && !fs.existsSync(path.join(home, 'hub', 'state.json')), 'state lives in SQLite');
  const archived = (await H.api('/api/sessions/claude:p1/messages')).body;
  assert.ok(archived.items.some((m) => m.kind === 'assistant' && m.text === 'line 1'), 'messages survive the restart in the archive');
  assert.ok((await H.api(`/api/runs/${run.id}`)).body.flow?.steps?.length, 'the run keeps its flow snapshot');
  // the partner answers after the restart → continues (its instruction is queued again by the recovery when the stop came before it was recorded)
  await H.until((s) => (s.sessions.find((x) => x.id === 'codex:p2')?.pendingCount || 0) >= 1);
  const up = await H.hook('codex', 'p2', 'UserPromptSubmit', { prompt: 'x' });
  assert.match(up.body?.hookSpecificOutput?.additionalContext || '', /line 1/, 'the prompt hook hands the queued b-turn instruction over');
  const r = await H.hook('codex', 'p2', 'Stop', { last_assistant_message: 'DONE all good' });
  assert.deepEqual(r.body, {});
  await H.until((s) => s.runs.find((x) => x.id === run.id)?.status === 'done'); // the hook is answered first; routing finishes in the background
  assert.equal((await H.api(`/api/runs/${run.id}`)).body.status, 'done');
  } finally { await H.stop(); }
  // token auth
  H = await startHub({ env: { AGENTHUB_TOKEN: 'sekrit' } });
  try {
    assert.equal((await fetch(`${H.base}/api/state`)).status, 401);
    assert.equal((await fetch(`${H.base}/api/state?token=sekrit`)).status, 200);
    assert.equal((await H.api('/api/state')).status, 200);
    assert.equal((await fetch(`${H.base}/`)).status, 200, 'UI shell is public');
    assert.equal((await fetch(`${H.base}/hook/claude`, { method: 'POST', body: '{}' })).status, 401);
  } finally { await H.stop(); }
});

test('first start after the rename migrates ~/.agent-hub to ~/.agenthub and leaves a symlink', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-migrate-'));
  const fakeHome = path.join(home, 'HOME');
  fs.mkdirSync(path.join(fakeHome, '.agent-hub'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.agent-hub', 'state.json'), JSON.stringify({ version: 1, sessions: { 'claude:old-1': { id: 'claude:old-1', agent: 'claude', sessionId: 'old-1', status: 'idle', messages: [], outbox: [], cwd: null } }, pairs: {} }));
  const H = await startHub({ home, noHomeEnv: true });
  try {
    const st = (await H.api('/api/state')).body;
    assert.equal(st.hub.home, path.join(fakeHome, '.agenthub'));
    assert.ok(st.sessions.some((s) => s.id === 'claude:old-1'), 'old state carried over');
    assert.ok(fs.existsSync(path.join(fakeHome, '.agenthub', 'state.db')), 'imported into SQLite');
    assert.ok(fs.readdirSync(path.join(fakeHome, '.agenthub')).some((f) => /^state\.json\.imported-.*\.bak$/.test(f)), 'state.json kept as a backup');
    assert.ok(fs.lstatSync(path.join(fakeHome, '.agent-hub')).isSymbolicLink(), 'legacy path is now a symlink');
    assert.match(H.log(), /migrated .*\.agent-hub → .*\.agenthub/);
  } finally { await H.stop(); }
});

test('an instruction queued for an inactive bound session survives a restart and reaches the same session when it resumes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-restart-inactive-'));
  let H = await startHub({ home });
  try {
    await H.hook('codex', 'saved-chat', 'SessionStart', { source: 'startup' });
    await H.hook('codex', 'saved-chat', 'SessionEnd', { reason: 'other' });
    await H.hook('claude', 'live-rev', 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'codex:saved-chat', reviewer: 'claude:live-rev' }, params: { task: 'Task kept across restart' }, hold: false })).body;
    assert.equal(run.status, 'running');
    assert.equal((await H.api('/api/sessions/codex:saved-chat')).body.outbox.length, 1);
    await H.stop();
    H = await startHub({ home });
    let s = (await H.api('/api/sessions/codex:saved-chat')).body;
    assert.equal(s.status, 'ended'); assert.equal(s.run?.id, run.id);
    assert.equal(s.outbox.length, 1); assert.match(s.outbox[0].text, /Task kept across restart/);
    const resumed = await H.hook('codex', 'saved-chat', 'SessionStart', { source: 'resume' });
    assert.match(resumed.body.hookSpecificOutput?.additionalContext || '', /Task kept across restart/);
    s = (await H.api('/api/sessions/codex:saved-chat')).body;
    assert.equal(s.status, 'idle'); assert.equal(s.outbox.length, 0);
    await H.hook('codex', 'saved-chat', 'UserPromptSubmit', { prompt: 'continue' });
    await H.hook('codex', 'saved-chat', 'Stop', { last_assistant_message: 'Done after restart and resume' });
    const st = await H.until((x) => x.runs.find((r) => r.id === run.id)?.step === 'review');
    assert.equal(st.runs.find((r) => r.id === run.id).step, 'review');
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});
