import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codexSetThreadName } from '../../server/transport/adapters.mjs';

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

function fixture(t, mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-label-helper-'));
  const bin = path.join(root, 'bin'), home = path.join(root, 'home'), hub = path.join(root, 'hub');
  for (const dir of [bin, home, hub]) fs.mkdirSync(dir);
  const pidFile = path.join(root, 'helper-pid.json'), termFile = path.join(root, 'term-received');
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({
    task: 'label-helper-lifecycle', root, mode, paths: ['bin/', 'home/', 'hub/', 'helper-pid.json', 'term-received', 'inventory.json'],
    ownedProcessReceipt: pidFile, sessions: [], flows: [], worktrees: [], liveHubUsed: false,
    cleanup: 'Kill only the helper PID recorded in helper-pid.json if still alive, verify absence, then remove this exact fixture root.',
  }, null, 2));
  if (mode !== 'launch-error') fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.AGENTHUB_LABEL_FIXTURE;
const mode = process.env.AGENTHUB_LABEL_MODE;
if (mode === 'timeout-slow-start') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
process.on('SIGTERM', () => fs.writeFileSync(path.join(root, 'term-received'), 'SIGTERM'));
fs.writeFileSync(path.join(root, 'helper-pid.json'), JSON.stringify({ pid: process.pid }));
setInterval(() => {}, 1000);
let buf = '';
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
if (mode === 'stdin-error') {
  // Close the read fd before Node creates a stream for it, then trigger the
  // adapter's next RPC write to the now-broken pipe.
  fs.closeSync(0);
  setTimeout(() => send({ id: 1, result: {} }), 30);
} else {
process.stdin.on('error', () => {});
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const message = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (mode.startsWith('timeout')) continue;
    if (message.id === 1) send({ id: 1, result: {} });
    else if (message.id === 2) {
      send(mode === 'rpc-error' ? { id: 2, error: { code: -32000, message: 'fixture rejected label' } } : { id: 2, result: {} });
    }
  }
});
}
`, { mode: 0o755 });
  const updates = { PATH: mode === 'launch-error' ? bin : `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, AGENTHUB_HOME: hub, CODEX_HOME: path.join(home, '.codex'), AGENTHUB_LABEL_FIXTURE: root, AGENTHUB_LABEL_MODE: mode };
  const saved = Object.fromEntries(Object.keys(updates).map(key => [key, process.env[key]]));
  Object.assign(process.env, updates);
  const pid = () => fs.existsSync(pidFile) ? JSON.parse(fs.readFileSync(pidFile, 'utf8')).pid : null;
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    const ownedPid = pid();
    if (ownedPid && alive(ownedPid)) {
      process.kill(ownedPid, 'SIGKILL');
      for (let i = 0; i < 100 && alive(ownedPid); i++) await delay(10);
      assert.equal(alive(ownedPid), false, 'fixture helper must be gone before its inventory is removed');
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { pid, termFile };
}

async function boundedCall(options) {
  let timeout;
  try {
    return await Promise.race([
      codexSetThreadName('fixture-thread', 'fixture label', options),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('label helper did not finish within 15 seconds')), 15000); }),
    ]);
  } finally { clearTimeout(timeout); }
}

for (const mode of ['success', 'rpc-error', 'timeout', 'timeout-slow-start', 'stdin-error']) {
  test(`Codex label helper ${mode}: resolves only after a TERM-resistant child exits`, async t => {
    const f = fixture(t, mode);
    // Includes process startup: allow scheduling headroom during the full suite.
    // The slow-start case reproduces startup exceeding the former 500 ms budget.
    const result = await boundedCall({ timeoutMs: 5000 });
    assert.ok(f.pid(), 'helper records its owned PID');
    assert.equal(alive(f.pid()), false, 'no helper may remain when the retry scheduler is released');
    assert.equal(fs.readFileSync(f.termFile, 'utf8'), 'SIGTERM', 'helper ignored the first termination signal');
    if (mode === 'success') assert.deepEqual(result, { ok: true });
    else {
      assert.equal(result.ok, false);
      if (mode === 'rpc-error') assert.deepEqual(JSON.parse(result.error), { code: -32000, message: 'fixture rejected label' });
      else if (mode.startsWith('timeout')) assert.match(result.error, /app-server did not answer within/);
      else assert.match(result.error, /app-server stdin:.*(?:EPIPE|closed|destroyed)/i);
    }
  });
}

test('Codex label helper launch failure resolves with the spawn error', async t => {
  const f = fixture(t, 'launch-error');
  const result = await boundedCall({ timeoutMs: 2000 });
  assert.equal(result.ok, false);
  assert.match(result.error, /ENOENT/);
  assert.equal(f.pid(), null);
});
