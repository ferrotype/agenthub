// `claude mcp ...` opens no conversation, and still fires SessionEnd when it exits. The installer and doctor run it, and
// every run left an empty session that could be found and asked. They mark what they run, and the hook client does not
// report such an end. Real hub, installer and hook client; `claude` is a stand-in.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startHub } from '../helpers.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HOOK = path.join(ROOT, 'hooks', 'hook-client.mjs');
let H, bin, env;
before(async () => { H = await startHub(); bin = path.join(H.tmp, 'stand-in'); fs.mkdirSync(bin); env = { PATH: `${bin}:/usr/bin:/bin`, HOME: H.fakeHome, AGENTHUB_HOME: path.join(H.tmp, 'installed'), AGENTHUB_URL: H.base, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }; });
after(() => H.stop());
const sessions = async () => (await H.api('/api/state')).body.sessions.map((s) => [s.sessionId, s.status]);
const hook = (id, event, more = {}) => assert.equal(spawnSync(process.execPath, [HOOK, 'claude'], { env: { ...env, ...more }, input: JSON.stringify({ session_id: id, cwd: H.tmp, hook_event_name: event, reason: 'other' }) }).status, 0);

test('the installer and doctor leave no session behind; every other end is reported as before', async () => {
  const store = path.join(H.tmp, 'entry'); const calls = path.join(H.tmp, 'calls.log');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'claude.mjs')}" "$@"\n`, { mode: 0o755 });
  // Like the CLI: it keeps one entry, and when it exits it runs its hook under a fresh id, with the environment it was given.
  fs.writeFileSync(path.join(bin, 'claude.mjs'), `import fs from 'node:fs'; import crypto from 'node:crypto'; import { spawnSync } from 'node:child_process';
const [store, calls, hook] = ${JSON.stringify([store, calls, HOOK])}; const verb = process.argv[3]; let code = 0;
if (verb === 'get') { if (fs.existsSync(store)) console.log(fs.readFileSync(store, 'utf8')); else code = 1; } else if (verb === 'remove') fs.rmSync(store); else fs.writeFileSync(store, process.argv.join(' '));
const ended = spawnSync(process.execPath, [hook, 'claude'], { input: JSON.stringify({ session_id: crypto.randomUUID(), cwd: process.cwd(), hook_event_name: 'SessionEnd', reason: 'other' }) });
fs.appendFileSync(calls, verb + ' ' + ended.status + '\\n'); process.exit(code);`);
  const agenthub = (...args) => { const r = spawnSync(process.execPath, [path.join(ROOT, 'cli', 'agenthub.mjs'), 'mcp', ...args, '--client', 'claude-code'], { encoding: 'utf8', cwd: H.tmp, env }); if (args[0] !== 'doctor') assert.equal(r.status, 0, r.stderr); };
  agenthub('install', '--dry-run'); agenthub('install'); agenthub('doctor'); agenthub('uninstall');
  assert.deepEqual([...new Set(fs.readFileSync(calls, 'utf8').trim().split('\n'))].sort(), ['add 0', 'get 0', 'remove 0'], 'each command ran, and its hook with it');
  assert.deepEqual(await sessions(), []);

  hook('by-hand', 'SessionEnd'); hook('marked', 'SessionStart', { AGENTHUB_NO_CONVERSATION: '1' });
  assert.deepEqual((await sessions()).sort(), [['by-hand', 'ended'], ['marked', 'idle']], 'an end without the mark counts, and with it everything but the end');
});
