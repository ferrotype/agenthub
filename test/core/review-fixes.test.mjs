import { startCodeHub as startHub } from '../code-fixture.mjs';
// Regression tests for the 2026-10-22 review round (docs/review-triage-2026-10-22.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sleep, makeRepo } from '../helpers.mjs';
import { NEW_FLOW_TEMPLATE } from '../../ui/lib/flowcheck.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let H;
test.before(async () => { H = await startHub(); });
test.after(async () => { await H.stop(); });

/** One raw HTTP exchange, so headers the fetch API would normalise (Host, Origin, Sec-Fetch-Site) reach the hub as written. */
const raw = (text) => new Promise((resolve) => {
  const s = net.connect(H.port, '127.0.0.1', () => s.write(text));
  let d = '';
  s.on('data', (c) => { d += c; });
  const done = () => resolve({ status: Number((d.match(/^HTTP\/1\.1 (\d+)/) || [])[1] || 0), body: (d.split('\r\n\r\n')[1] || '').trim() });
  s.on('close', done); s.on('error', done);
  setTimeout(() => s.destroy(), 3000);
});
const post = (p, body, extra = '') => { const b = JSON.stringify(body); return raw(`POST ${p} HTTP/1.1\r\nHost: 127.0.0.1\r\n${extra}Content-Length: ${Buffer.byteLength(b)}\r\nConnection: close\r\n\r\n${b}`); };
/** A hook POST whose socket we keep so we can abandon it like an agent that cancelled its Stop hook. */
const openHook = (agent, body) => {
  const b = JSON.stringify(body);
  const s = net.connect(H.port, '127.0.0.1', () => s.write(`POST /hook/${agent} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`));
  let d = '';
  s.on('data', (c) => { d += c; }); s.on('error', () => {});
  return { socket: s, response: () => d };
};
const runScript = (script, args, { input, env = {} } = {}) => new Promise((resolve) => {
  const c = spawn(process.execPath, [path.join(ROOT, 'hooks', script), ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('close', (code) => resolve({ code, out, err }));
  c.stdin.end(input ?? '');
});
const session = async (id) => (await H.api(`/api/sessions/${id}`)).body;
const waitFor = async (pred, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (pred()) return true; await sleep(40); } return pred(); };

test('request boundary: foreign Host, foreign Origin, cross-site fetch and non-JSON bodies are refused; the UI and hooks pass', async () => {
  await H.hook('claude', 'rb-1', 'SessionStart', { source: 'startup' });
  assert.equal((await raw('GET /api/state HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n')).status, 400, 'unexpected Host');
  assert.equal((await raw('GET /api/state HTTP/1.1\r\nHost: localhost:4777\r\nConnection: close\r\n\r\n')).status, 200, 'loopback Host with a port');
  assert.equal((await post('/api/sessions/claude:rb-1/send', { text: 'x' }, 'Origin: http://evil.example\r\nContent-Type: application/json\r\n')).status, 403, 'foreign Origin');
  assert.equal((await post('/api/sessions/claude:rb-1/send', { text: 'x' }, 'Sec-Fetch-Site: cross-site\r\nContent-Type: application/json\r\n')).status, 403, 'cross-site fetch');
  assert.equal((await post('/api/sessions/claude:rb-1/send', { text: 'x' }, 'Content-Type: text/plain\r\n')).status, 415, 'non-JSON body');
  assert.equal((await post('/api/sessions/claude:rb-1/send', { text: 'one' }, `Origin: http://127.0.0.1:${H.port}\r\nContent-Type: application/json\r\n`)).status, 200, 'the hub\'s own page');
  assert.equal((await post('/api/sessions/claude:rb-1/send', { text: 'two' }, 'Origin: http://localhost:5173\r\nContent-Type: application/json\r\n')).status, 200, 'another loopback page');
  assert.equal((await raw('POST /api/alerts/ack-all HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')).status, 200, 'bodiless UI action without a Content-Type');
  assert.equal((await session('claude:rb-1')).outbox.length, 2, 'only the two allowed sends landed');
});

test('a malformed request line or body is a 400 and the hub stays up', async () => {
  assert.equal((await raw('GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')).status, 400);
  assert.equal((await fetch(`${H.base}/healthz`)).status, 200, 'alive after a bad request line');
  assert.equal((await raw('POST /hook/claude HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 7\r\nConnection: close\r\n\r\nnot {}!')).status, 400, 'bad JSON');
  assert.equal((await H.api('/hook/claude', [1, 2])).status, 400, 'hook input must be an object');
  assert.equal((await H.api('/hook/claude', { session_id: '../x', hook_event_name: 'SessionStart' })).status, 400, 'bad session id');
  assert.equal((await H.api('/hook/claude', { session_id: 'ok-1', hook_event_name: 'UserPromptSubmit', prompt: { not: 'a string' } })).status, 200, 'non-string fields are coerced, not fatal');
  assert.equal((await fetch(`${H.base}/healthz`)).status, 200);
});

test('ids: prototype keys never resolve to a session or a run', async () => {
  await H.hook('claude', 'pp-1', 'SessionStart', { source: 'startup' });
  for (const id of ['__proto__', 'constructor', 'claude:__proto__']) {
    assert.equal((await H.api(`/api/sessions/${id}/mute`, { muted: true })).status, 404, id);
    assert.equal((await H.api(`/api/sessions/${id}`)).status, 404, id);
  }
  assert.ok([400, 404].includes((await H.api('/api/runs/__proto__/stop', {})).status));
  assert.equal((await H.api('/api/sessions/claude:pp-1/send', { text: 'still delivered' })).body.transport, 'outbox-next-prompt', 'nothing got muted');
});

test('a held Stop hook whose client left is not used for delivery; a new prompt releases a stale hold', async () => {
  const A = 'dh-a', B = 'dh-b';
  await H.hook('claude', A, 'SessionStart', { source: 'startup' }); await H.hook('codex', B, 'SessionStart', { source: 'startup' });
  const start = async () => (await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: `claude:${A}`, b: `codex:${B}` }, params: { task: 't' }, hold: true })).body;
  let run = await start();
  await H.hook('claude', A, 'UserPromptSubmit', { prompt: 'go' }); // takes the kickoff prompt
  const h1 = openHook('claude', { session_id: A, cwd: H.tmp, hook_event_name: 'Stop', last_assistant_message: 'ping 1' });
  await H.until((s) => s.sessions.find((x) => x.id === `claude:${A}`)?.held);
  h1.socket.destroy(); // the agent cancelled its Stop hook (Esc / hook timeout)
  await H.until((s) => !s.sessions.find((x) => x.id === `claude:${A}`)?.held);
  const sent = await H.api(`/api/sessions/claude:${A}/send`, { text: 'after the hook died' });
  assert.equal(sent.body.transport, 'outbox-next-prompt', 'not handed to a dead hold');
  assert.match((await session(`claude:${A}`)).outbox.at(-1).text, /after the hook died/);
  await H.api(`/api/runs/${run.id}/stop`, {});
  // a stale hold is released when the session shows a sign of life
  run = await start();
  await H.hook('claude', A, 'UserPromptSubmit', { prompt: 'go again' });
  const h2 = openHook('claude', { session_id: A, cwd: H.tmp, hook_event_name: 'Stop', last_assistant_message: 'ping 2' });
  await H.until((s) => s.sessions.find((x) => x.id === `claude:${A}`)?.held);
  await H.hook('claude', A, 'UserPromptSubmit', { prompt: 'typed meanwhile' });
  assert.ok(await waitFor(() => /HTTP\/1\.1 200/.test(h2.response())), 'the held hook was answered');
  assert.equal((await session(`claude:${A}`)).held, false);
  h2.socket.destroy();
  await H.api(`/api/runs/${run.id}/stop`, {});
  for (const [a, id] of [['claude', A], ['codex', B]]) await H.hook(a, id, 'SessionEnd', { reason: 'other' });
});

test('a run without hold answers the Stop hook before its checks finish', async () => {
  const I = 'nb-i', R = 'nb-r';
  await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
  const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', testCommand: 'sleep 2' } })).body;
  await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'go' });
  const t0 = Date.now();
  const r = await H.hook('claude', I, 'Stop', { last_assistant_message: 'done, tests pass' });
  const took = Date.now() - t0;
  assert.deepEqual(r.body, {}); assert.ok(took < 1500, `answered in ${took} ms while the 2 s check runs`);
  const st = await H.until((s) => s.runs.find((x) => x.id === run.id)?.step === 'review', 8000);
  assert.equal(st.runs.find((x) => x.id === run.id).step, 'review');
  await H.api(`/api/runs/${run.id}/stop`, {});
  for (const [a, id] of [['claude', I], ['codex', R]]) await H.hook(a, id, 'SessionEnd', { reason: 'other' });
});

test('stopping a run while its checks run does not route the old turn', async () => {
  const I = 'sc-i', R = 'sc-r';
  await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
  const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', testCommand: 'sleep 1' } })).body;
  await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'go' });
  await H.hook('claude', I, 'Stop', { last_assistant_message: 'first increment' });
  await H.api(`/api/runs/${run.id}/stop`, {});
  await sleep(1800);
  const R1 = (await H.api(`/api/runs/${run.id}`)).body;
  assert.equal(R1.status, 'stopped'); assert.equal(R1.step, 'implement', 'no step entered after the stop');
  assert.equal((await session(`codex:${R}`)).outbox.length, 0, 'no step prompt reached the reviewer');
  for (const [a, id] of [['claude', I], ['codex', R]]) await H.hook(a, id, 'SessionEnd', { reason: 'other' });
});

test('the UI flow template saves; shape errors are 400s with a reason', async () => {
  const flow = structuredClone(NEW_FLOW_TEMPLATE); flow.id = 'tpl-test'; flow.name = 'Template test';
  let r = await H.api('/api/flows/tpl-test', flow, 'PUT');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const check = flow.steps.find((s) => s.route?.verdict);
  const map = structuredClone(flow); map.steps.find((s) => s.id === check.id).route.verdict = { '^APPROVED': 'done' };
  r = await H.api('/api/flows/tpl-test', map, 'PUT'); assert.equal(r.status, 400); assert.match(r.body.error, /verdict/);
  const re = structuredClone(flow); re.steps.find((s) => s.id === check.id).route.verdict = [{ pattern: '(', to: 'done' }];
  r = await H.api('/api/flows/tpl-test', re, 'PUT'); assert.equal(r.status, 400); assert.match(r.body.error, /regex/i);
  const id = structuredClone(flow); id.id = '../escape';
  r = await H.api(`/api/flows/${encodeURIComponent('../escape')}`, id, 'PUT'); assert.ok([400, 404].includes(r.status), `escaping id refused (${r.status})`);
  assert.equal((await H.api('/api/flows/tpl-test')).status, 200, 'the valid flow is still there');
  await H.api('/api/flows/tpl-test', {}, 'DELETE');
});

test('worktree removal needs only the path', async () => {
  const repo = makeRepo(path.join(H.tmp, 'wt-repo'));
  assert.equal((await H.api('/api/repos', { root: repo })).status, 200);
  const made = await H.api('/api/repos/worktrees', { root: repo, branch: 'wt-del-test' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const del = await H.api('/api/repos/worktrees', { path: made.body.path, force: true }, 'DELETE');
  assert.equal(del.status, 200, JSON.stringify(del.body));
});

test('idle_prompt is not an attention state; permission_prompt is', async () => {
  await H.hook('claude', 'np-1', 'SessionStart', { source: 'startup' });
  await H.hook('claude', 'np-1', 'Notification', { notification_type: 'idle_prompt', message: 'waiting for input' });
  assert.equal((await session('claude:np-1')).attention, null);
  await H.hook('claude', 'np-1', 'Notification', { notification_type: 'permission_prompt', message: 'allow?' });
  assert.equal((await session('claude:np-1')).attention?.type, 'permission_prompt');
});

test('a large delivery uses a small hook payload with a lossless archive reference', async () => {
  await H.hook('claude', 'cap-1', 'SessionStart', { source: 'startup' });
  for (const i of [1, 2, 3]) await H.api('/api/sessions/claude:cap-1/send', { text: `part ${i} ${'x'.repeat(30_000)}` });
  const r = await runScript('hook-client.mjs', ['claude'], { input: JSON.stringify({ session_id: 'cap-1', cwd: H.tmp, hook_event_name: 'UserPromptSubmit', prompt: 'hi' }), env: { AGENTHUB_URL: H.base } });
  const ctx = JSON.parse(r.out).hookSpecificOutput.additionalContext;
  assert.ok(ctx.length < 4000, `compact (${ctx.length})`); assert.match(ctx, /Nothing has been cut/);
  const command = ctx.split('\n').find((line) => line.includes("'instruction' 'read'")).replace(' --offset 0 --limit 12000', '');
  assert.equal(execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' }), [1, 2, 3].map((i) => `part ${i} ${'x'.repeat(30_000)}`).join('\n\n'));
});

test('spawn: a missing binary is a 502, not a crash; a bad cwd is a 400', async () => {
  const P = await startHub({ env: { PATH: '/usr/bin:/bin' } });
  try {
    assert.equal((await P.api('/api/spawn', { agent: 'codex', prompt: 'hi', cwd: '/nonexistent/dir' })).status, 400);
    assert.equal((await P.api('/api/spawn', { agent: 'codex', prompt: 'hi', cwd: P.fakeHome })).status, 400, 'the hub\'s own home directory');
    const untrusted = await P.api('/api/spawn', { agent: 'claude', prompt: 'hi', cwd: P.tmp });
    assert.equal(untrusted.status, 400); assert.match(untrusted.body.error, /trust/, 'background claude needs a trusted folder');
    const r = await P.api('/api/spawn', { agent: 'codex', prompt: 'hi', cwd: P.tmp });
    assert.equal(r.status, 502, JSON.stringify(r.body)); assert.match(r.body.error, /could not start codex/);
    assert.equal((await fetch(`${P.base}/healthz`)).status, 200, 'hub alive');
  } finally { await P.stop(); }
});

test('ChatGPT app helper forks are marked and kept out of the session list', async () => {
  await H.hook('codex', 'helper-1', 'SessionStart', { source: 'fork' });
  await H.hook('codex', 'helper-1', 'UserPromptSubmit', { prompt: 'This is an app-generated request for a suggested next user message. The user did not write this message.' });
  await H.hook('codex', 'helper-1', 'Stop', { last_assistant_message: '{"suggestion":null}' });
  const st = (await H.api('/api/state')).body;
  assert.ok(!st.sessions.some((s) => s.id === 'codex:helper-1'), 'not listed');
  const s = (await H.api('/api/sessions/codex:helper-1')).body;
  assert.equal(s.helper, true); assert.match(s.name, /helper/);
  await H.hook('codex', 'real-1', 'SessionStart', { source: 'startup' });
  await H.hook('codex', 'real-1', 'UserPromptSubmit', { prompt: 'let us do some work' });
  assert.ok((await H.api('/api/state')).body.sessions.some((s) => s.id === 'codex:real-1'), 'ordinary sessions stay listed');
});
