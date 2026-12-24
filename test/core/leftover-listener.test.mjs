// A Claude CLI that is killed leaves its listener (hooks/mailbox.mjs) behind, and the conversation is often open again a
// moment later, in a new process with a listener of its own. The old one must not take that one's place: what it gets
// wakes nobody and is lost.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHub, sleep } from '../helpers.mjs';

const MAILBOX = fileURLToPath(new URL('../../hooks/mailbox.mjs', import.meta.url));
const started = new Set(); let H;
after(async () => { for (const p of started) p.kill('SIGKILL'); await H?.stop(); });

/** A running process that stands for a Claude CLI. */
const cli = () => { const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); started.add(p); return p; };
const kill = (p) => new Promise((resolve) => { p.once('exit', resolve); p.kill('SIGKILL'); });
/** The installed listener, as the CLI with this process id runs it. `done`: its exit code, and the text it had for the conversation. */
const listen = (base, id, pid) => {
  const l = spawn(process.execPath, [MAILBOX, 'claude'], { env: { PATH: process.env.PATH, AGENTHUB_URL: base, ...(pid ? { CLAUDE_PID: String(pid) } : {}) }, stdio: ['pipe', 'ignore', 'pipe'] });
  started.add(l); let text = ''; l.stderr.on('data', (d) => { text += d; });
  l.stdin.end(JSON.stringify({ session_id: id, hook_event_name: 'SessionStart' }));
  l.done = new Promise((resolve) => l.on('close', (code) => resolve({ code, text })));
  return l;
};
const within = (ms, promise) => { let timer; return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms, 'still there'); })]).finally(() => clearTimeout(timer)); };

test('the listener of a killed CLI does not take the place of the next one', async () => {
  H = await startHub(); const sid = 'claude:reopened';
  const start = (p, source) => H.hook('claude', 'reopened', 'SessionStart', { source, hub_env: { CLAUDE_PID: String(p.pid) } });
  const old = cli(); await start(old, 'startup'); const left = listen(H.base, 'reopened', old.pid);
  await H.until((s) => s.sessions.find((x) => x.id === sid)?.mailbox);
  await kill(old);
  // This start makes the hub send the old listener away. That one may come back: a start hook can be later than its listener.
  const next = cli(); await start(next, 'resume');
  const poll = fetch(`${H.base}/mailbox/${encodeURIComponent(sid)}?wait=8000&pid=${next.pid}`);
  const ended = await within(3000, left.done);
  await H.api(`/api/sessions/${sid}/send`, { text: 'for the open chat' });
  const answer = await poll;
  assert.deepEqual([answer.status, (await answer.json()).text], [200, 'for the open chat'], 'the listener of the new process kept its place and got the message');
  assert.deepEqual(ended, { code: 0, text: '' }, 'the old one ended without a message');
});

test('a listener in the middle of a poll ends when its CLI is killed, and only then', async () => {
  // This hub answers no poll, so nothing but the listener itself can notice: a real one cannot see a process in a container.
  let polls = 0; const hub = http.createServer(() => { polls += 1; });
  await new Promise((resolve) => hub.listen(0, '127.0.0.1', resolve)); const base = `http://127.0.0.1:${hub.address().port}`;
  const killed = cli(); const left = listen(base, 'killed', killed.pid);
  const others = [listen(base, 'open', cli().pid), listen(base, 'another-users', 1), listen(base, 'names-no-process')];
  try {
    const until = Date.now() + 8000; while (polls < 4 && Date.now() < until) await sleep(20);
    assert.equal(polls, 4);
    await kill(killed);
    assert.deepEqual(await within(6000, left.done), { code: 0, text: '' });
    assert.deepEqual([others.map((l) => l.exitCode), polls], [[null, null, null], 4], 'the others wait on in their polls');
  } finally { hub.closeAllConnections(); hub.close(); }
});
