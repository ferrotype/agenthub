import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub } from './helpers.mjs';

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
  // the partner answers after the restart → continues
  await H.hook('codex', 'p2', 'UserPromptSubmit', { prompt: 'x' });
  const r = await H.hook('codex', 'p2', 'Stop', { last_assistant_message: 'DONE all good' });
  assert.deepEqual(r.body, {});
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
