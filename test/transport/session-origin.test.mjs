// Which app a session belongs to, seen from the process side: what a CLI the hub starts is told, and whether one process
// runs below another. Real processes, a stub in place of the CLI: no provider and no hub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { runsInside, spawnSession } from '../../server/transport/adapters.mjs';

test('runsInside: a process below another one, at any depth, and nothing else', async (t) => {
  const shell = spawn('/bin/sh', ['-c', 'sleep 120 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'] }); const beside = spawn('sleep', ['120']);
  const grandchild = Number(String((await once(shell.stdout, 'data'))[0]));
  t.after(() => { process.kill(grandchild); shell.kill(); beside.kill(); });
  assert.deepEqual([runsInside(shell.pid, process.pid), runsInside(grandchild, process.pid), runsInside(grandchild, shell.pid)], [true, true, true]);
  assert.deepEqual([runsInside(process.pid, shell.pid), runsInside(beside.pid, shell.pid), runsInside(shell.pid, shell.pid), runsInside(999999999, process.pid)], [false, false, false, false]);
});

test('a session started by a hub that runs in a Desktop chat\'s shell is not told that it is that chat', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-origin-'));
  const had = { ...process.env };
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in had)) delete process.env[k]; Object.assign(process.env, had); fs.rmSync(dir, { recursive: true, force: true }); });
  const seen = path.join(dir, 'seen.txt');
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\necho "[$CLAUDE_CODE_ENTRYPOINT|$CLAUDE_CODE_HOST_SESSION_ID|$KEPT]" > "${seen}"\n`, { mode: 0o755 });
  Object.assign(process.env, { PATH: `${dir}${path.delimiter}${had.PATH}`, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_HOST_SESSION_ID: 'local_chat', KEPT: 'kept' });
  await new Promise((done, fail) => { spawnSession({ agent: 'claude', cwd: dir, prompt: 'work', background: false, logDir: dir, onExit: done }).catch(fail); });
  assert.equal(fs.readFileSync(seen, 'utf8').trim(), '[||kept]');
});
