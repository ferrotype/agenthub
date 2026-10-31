// The human gate with launched (one-shot CLI) roles: a held reviewer must survive the pause.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub, sleep } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-gatebin-'));
for (const agent of ['claude', 'codex']) {
  const f = path.join(BIN, agent);
  fs.writeFileSync(f, `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, 'test', 'fake-agent.mjs')}" ${agent} "$@"\n`);
  fs.chmodSync(f, 0o755);
}
const QUEUE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-gatequeue-'));
// The fake agents write their argv and transcript into the (non-Git) work folder: not evidence, excluded hub-wide.
const ENV = { PATH: `${BIN}:/usr/bin:/bin`, AGENTHUB_HOLD_SECONDS: '30', AGENTHUB_LAUNCH_TIMEOUT_SECONDS: '30', FAKE_QUEUE_DIR: QUEUE_DIR, AGENTHUB_SNAPSHOT_EXCLUDE: '**/fake-*,**/transcript-*.jsonl' };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const waitFor = async (pred, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await pred()) return true; await sleep(100); } return !!(await pred()); };
const workdir = (cfg) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-gaterole-'))); fs.writeFileSync(path.join(d, 'fake-agent.json'), JSON.stringify(cfg)); return d; };
const REVIEW = 'Review follows.\n```json\n' + JSON.stringify({ schema: 'review.v1', subject: 'code', verdict: 'changes_requested', summary: 'One thing to fix.', items: [{ id: 'r1', severity: 'major', kind: 'bug', file: 'src/a.js', lines: [5], step: null, title: 'Null check', detail: 'parse() dereferences null.', suggestion: 'Guard it.' }], notes: null }) + '\n```';
const runOf = (st, id) => st.runs.find((x) => x.id === id);

let H;
before(async () => { H = await startHub({ env: ENV }); });
after(async () => { await H.stop(); });

test('launched roles: the held reviewer survives the pause, a returned review reaches it, approval ends the run and the processes exit', async () => {
  const dir = workdir({ claude: { reply: 'implemented via cli' }, codex: { reply: REVIEW } });
  const res = await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T', maxRounds: 3, humanReview: 'all' }, launch: { implementer: { provider: 'claude-cli', cwd: dir }, reviewer: { provider: 'codex-cli', cwd: dir } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const id = res.body.id;
  let st = await H.until((s) => runOf(s, id)?.status === 'paused', 25000);
  assert.equal(runOf(st, id)?.status, 'paused', 'the structured review paused the run');
  const L = (await H.api(`/api/runs/${id}`)).body.launch.reviewer;
  assert.equal(L.state, 'registered'); assert.equal(L.exit, null, 'reviewer process has not exited');
  assert.ok(alive(L.pid), 'reviewer process alive while paused');
  assert.equal(st.sessions.find((x) => x.id === L.sessionId)?.held, true, 'its Stop hook is held through the pause');
  // return: the note answers the held hook; the fake reviewer sends its review again → a second pause, process still alive
  assert.equal((await H.api(`/api/runs/${id}/gate`, { action: 'return', note: 'name the function' })).status, 200);
  st = await H.until((s) => runOf(s, id)?.status === 'paused' && runOf(s, id).history.filter((h) => h.event === 'paused').length >= 2, 25000);
  assert.equal(runOf(st, id).history.filter((h) => h.event === 'paused').length, 2);
  assert.ok(alive(L.pid), 'reviewer still alive after the return round trip');
  // approve → finish → the run ends, both launched processes exit
  const done = await H.api(`/api/runs/${id}/gate`, { action: 'approve', note: 'fine' });
  assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.step, 'finish');
  await H.until((s) => runOf(s, id)?.status === 'done', 25000);
  const final = (await H.api(`/api/runs/${id}`)).body;
  assert.equal(final.outcome, 'approved');
  assert.ok(await waitFor(() => !alive(L.pid) && !alive(final.launch.implementer.pid)), 'launched processes exited after the run');
});
