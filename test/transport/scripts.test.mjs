import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub, sleep } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const run = (script, args, { input, env = {} } = {}) => new Promise((resolve) => {
  const c = spawn(process.execPath, [path.join(ROOT, 'hooks', script), ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('close', (code) => resolve({ code, out, err }));
  c.stdin.end(input ?? '');
});

test('hook-client: forwards to the hub, prints only non-empty decisions, never fails the agent', async () => {
  const H = await startHub();
  const base = { session_id: 'hc-1', cwd: H.tmp, hook_event_name: 'SessionStart', source: 'startup' };
  let r = await run('hook-client.mjs', ['claude'], { input: JSON.stringify(base), env: { AGENTHUB_URL: H.base } });
  assert.equal(r.code, 0); assert.equal(r.out, '', 'empty decision prints nothing');
  assert.equal((await H.api('/api/sessions/claude:hc-1')).status, 200);
  await H.api('/api/sessions/claude:hc-1/send', { text: 'injected' });
  r = await run('hook-client.mjs', ['claude'], { input: JSON.stringify({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'hi' }), env: { AGENTHUB_URL: H.base } });
  assert.equal(r.code, 0); assert.match(JSON.parse(r.out).hookSpecificOutput.additionalContext, /injected/);
  // hub down → silent exit 0, fast
  const t0 = Date.now();
  r = await run('hook-client.mjs', ['codex'], { input: JSON.stringify(base), env: { AGENTHUB_URL: 'http://127.0.0.1:1' } });
  assert.equal(r.code, 0); assert.equal(r.out, ''); assert.ok(Date.now() - t0 < 2000);
  // garbage stdin, bad agent name
  r = await run('hook-client.mjs', ['claude'], { input: 'not json', env: { AGENTHUB_URL: H.base } }); assert.equal(r.code, 0);
  r = await run('hook-client.mjs', ['gemini'], { input: '{}' }); assert.equal(r.code, 0); assert.match(r.err, /usage/);
  // token
  await H.stop();
  const T = await startHub({ env: { AGENTHUB_TOKEN: 'tok' } });
  r = await run('hook-client.mjs', ['claude'], { input: JSON.stringify(base), env: { AGENTHUB_URL: T.base } });
  assert.equal((await T.api('/api/sessions/claude:hc-1')).status, 404, 'unauthorized post was ignored');
  r = await run('hook-client.mjs', ['claude'], { input: JSON.stringify(base), env: { AGENTHUB_URL: T.base, AGENTHUB_TOKEN: 'tok' } });
  assert.equal((await T.api('/api/sessions/claude:hc-1')).status, 200);
  await T.stop();
});

test('hook-client: a reset socket is retried with the same event id, a bounded number of times; lost events are reported', async (t) => {
  const net = await import('node:net');
  const decision = JSON.stringify({ decision: 'block', reason: 'go on' });
  let hits = 0; let resetFirst = 1; let truncate = false; const bodies = [];
  // The first `resetFirst` connections are reset once the request arrives (a hub that died mid-hold, a full accept queue); later ones get the decision.
  const server = net.createServer((sock) => {
    hits += 1;
    const mine = hits;
    let buf = '';
    sock.on('data', (c) => {
      buf += c; const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
      const len = Number(/content-length: (\d+)/i.exec(buf)?.[1] || 0); if (Buffer.byteLength(buf.slice(i + 4)) < len) return;
      bodies.push(JSON.parse(buf.slice(i + 4)));
      if (mine <= resetFirst) {
        if (truncate) sock.end('HTTP/1.1 200 OK\r\ncontent-length: 10\r\nconnection: close\r\n\r\n{');
        else sock.destroy();
        return;
      }
      sock.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(decision)}\r\nconnection: close\r\n\r\n${decision}`);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-hookdrops-'));
  t.after(() => { server.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const env = { AGENTHUB_URL: `http://127.0.0.1:${server.address().port}`, AGENTHUB_HOME: home };
  let r = await run('hook-client.mjs', ['claude'], { input: JSON.stringify({ session_id: 'rs-1', hook_event_name: 'Stop', last_assistant_message: 'x' }), env });
  assert.equal(r.code, 0); assert.deepEqual(JSON.parse(r.out), { decision: 'block', reason: 'go on' }); assert.equal(hits, 2, 'one retry after the reset');
  assert.ok(bodies[0].hub_event_id && bodies[0].hub_event_id === bodies[1].hub_event_id, 'the retry carries the same event id, so the hub handles it once');
  // Any event is retried the same way (the hub answers a retry of an event it already handled with that answer).
  hits = 0; bodies.length = 0;
  r = await run('hook-client.mjs', ['codex'], { input: JSON.stringify({ session_id: 'rs-1', hook_event_name: 'PostToolUse', tool_use_id: 'x' }), env });
  assert.equal(r.code, 0); assert.equal(hits, 2); assert.equal(bodies[0].hub_event_id, bodies[1].hub_event_id);
  // A connection can also drop after the headers and only part of the decision.
  hits = 0; bodies.length = 0; truncate = true;
  r = await run('hook-client.mjs', ['codex'], { input: JSON.stringify({ session_id: 'rs-1', hook_event_name: 'Stop' }), env });
  assert.equal(r.code, 0); assert.equal(hits, 2); assert.equal(bodies[0].hub_event_id, bodies[1].hub_event_id);
  assert.deepEqual(JSON.parse(r.out), { decision: 'block', reason: 'go on' });
  truncate = false;
  // A hub that stays unreachable: bounded attempts (1 + 3), the event is counted as dropped and reported with the next event that gets through.
  hits = 0; bodies.length = 0; resetFirst = 100;
  r = await run('hook-client.mjs', ['codex'], { input: JSON.stringify({ session_id: 'rs-1', hook_event_name: 'PostToolUse', tool_use_id: 'y' }), env });
  assert.equal(r.code, 0); assert.equal(r.out, ''); assert.equal(hits, 4, 'bounded retries');
  assert.equal(fs.readFileSync(path.join(home, 'hooks-dropped.jsonl'), 'utf8').trim().split('\n').length, 1);
  hits = 0; bodies.length = 0; resetFirst = 0;
  r = await run('hook-client.mjs', ['codex'], { input: JSON.stringify({ session_id: 'rs-1', hook_event_name: 'Stop', last_assistant_message: 'y' }), env });
  assert.equal(hits, 1); assert.deepEqual(bodies[0].hub_dropped.map((d) => [d.event, d.code]), [['PostToolUse', 'ECONNRESET']]);
  assert.deepEqual(fs.readdirSync(home).filter((f) => f.startsWith('hooks-dropped')), [], 'reported once, then forgotten');
});

test('mailbox: exits 2 with the message when woken, 0 when replaced or on hub loss', async () => {
  const H = await startHub();
  await H.hook('claude', 'mb-1', 'SessionStart', { source: 'startup' });
  const input = JSON.stringify({ session_id: 'mb-1', hook_event_name: 'Stop' });
  const p1 = run('mailbox.mjs', ['claude'], { input, env: { AGENTHUB_URL: H.base } });
  await H.until((s) => s.sessions.find((x) => x.id === 'claude:mb-1')?.mailbox, 5000);
  const p2 = run('mailbox.mjs', ['claude'], { input, env: { AGENTHUB_URL: H.base } });
  const r1 = await p1; assert.equal(r1.code, 0, 'replaced poller exits quietly');
  await H.until((s) => s.sessions.find((x) => x.id === 'claude:mb-1')?.mailbox, 5000);
  const sent = await H.api('/api/sessions/claude:mb-1/send', { text: 'wake up now' });
  assert.equal(sent.body.transport, 'mailbox');
  const r2 = await p2; assert.equal(r2.code, 2); assert.equal(r2.err, 'wake up now');
  // no session id → exit 0 immediately; hub down → exit 0
  assert.equal((await run('mailbox.mjs', ['claude'], { input: '{}', env: { AGENTHUB_URL: H.base } })).code, 0);
  assert.equal((await run('mailbox.mjs', ['claude'], { input, env: { AGENTHUB_URL: 'http://127.0.0.1:1', AGENTHUB_MAILBOX_RETRY_SECONDS: '0' } })).code, 0);
  const p3 = run('mailbox.mjs', ['claude'], { input, env: { AGENTHUB_URL: H.base, AGENTHUB_MAILBOX_RETRY_SECONDS: '0' } });
  await H.until((s) => s.sessions.find((x) => x.id === 'claude:mb-1')?.mailbox, 5000);
  await H.stop();
  assert.equal((await p3).code, 0, 'hub shutdown releases the poller cleanly');
});

test('mailbox waits for SessionStart to revive an ended session', async () => {
  const H = await startHub();
  const id = 'mb-resume';
  await H.hook('claude', id, 'SessionStart', { source: 'startup' });
  await H.hook('claude', id, 'SessionEnd', { reason: 'resume' });
  const input = JSON.stringify({ session_id: id, hook_event_name: 'SessionStart' });
  const poller = run('mailbox.mjs', ['claude'], { input, env: { AGENTHUB_URL: H.base } });
  await sleep(200); // let the poller see 410 before SessionStart is processed
  await H.hook('claude', id, 'SessionStart', { source: 'resume' });
  const state = await H.until((s) => s.sessions.find((x) => x.id === `claude:${id}`)?.mailbox, 3000);
  assert.ok(state.sessions.find((x) => x.id === `claude:${id}`)?.mailbox, 'poller survived the temporary 410');
  const sent = await H.api(`/api/sessions/claude:${id}/send`, { text: 'resume delivery' });
  assert.equal(sent.body.transport, 'mailbox');
  const result = await poller;
  assert.equal(result.code, 2);
  assert.equal(result.err, 'resume delivery');
  await H.stop();
});

test('install.mjs: user-level install/uninstall against a fake HOME, idempotent', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-install-'));
  fs.mkdirSync(path.join(home, '.claude')); fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
  const env = { ...process.env, HOME: home, AGENTHUB_HOME: path.join(home, '.agenthub') };
  const out = execFileSync(process.execPath, [path.join(ROOT, 'install.mjs')], { env, encoding: 'utf8' });
  assert.match(out, /hook scripts copied/);
  const cl = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(cl.model, 'x', 'other settings preserved');
  assert.equal(cl.hooks.Stop[0].hooks[0].command, 'echo mine', 'existing hook preserved');
  assert.equal(cl.hooks.Stop.length, 2); assert.equal(cl.hooks.Stop[1].hooks.length, 2, 'client + mailbox on Stop');
  assert.ok(cl.hooks.Stop[1].hooks[1].asyncRewake);
  assert.ok(fs.existsSync(path.join(home, '.agenthub', 'hooks', 'hook-client.mjs')));
  const cx = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'));
  assert.deepEqual(Object.keys(cx.hooks).sort(), ['Interrupt', 'PostToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'SubagentStart', 'SubagentStop', 'UserPromptSubmit']);
  assert.deepEqual(Object.keys(cl.hooks).filter((e) => e.startsWith('Subagent')).sort(), ['SubagentStart', 'SubagentStop'], 'native children are observed in both runtimes');
  assert.ok(cl.hooks.StopFailure && cl.hooks.Interrupt, 'a failed or interrupted Claude turn reaches the hub');
  assert.ok(!cl.hooks.SubagentStart.at(-1).hooks.some((h) => h.asyncRewake || h.async), 'child lifecycle hooks are ordered and never wake the session');
  assert.equal(cx.hooks.SessionEnd[0].hooks[0].timeout, 3, 'codex SessionEnd max timeout');
  execFileSync(process.execPath, [path.join(ROOT, 'install.mjs')], { env, encoding: 'utf8' }); // again
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).hooks.Stop.length, 2, 'idempotent');
  execFileSync(process.execPath, [path.join(ROOT, 'install.mjs'), '--uninstall'], { env, encoding: 'utf8' });
  const after = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(after.hooks, { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] }, 'only ours removed');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8')).hooks, {});
  assert.ok(fs.readdirSync(path.join(home, '.claude')).some((f) => f.includes('agent-hub.bak')), 'backup written');
  // project-level
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-proj-'));
  execFileSync(process.execPath, [path.join(ROOT, 'install.mjs'), '--project', proj, '--claude'], { env, encoding: 'utf8' });
  assert.ok(fs.existsSync(path.join(proj, '.claude', 'settings.json'))); assert.ok(!fs.existsSync(path.join(proj, '.codex', 'hooks.json')));
});

test('the installation guide lists the hooks each client gets on upgrade', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-hook-upgrade-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENTHUB_HOME: path.join(home, '.agenthub') };
  const install = () => execFileSync(process.execPath, [path.join(ROOT, 'install.mjs')], { env });
  const files = [path.join(home, '.claude', 'settings.json'), path.join(home, '.codex', 'hooks.json')];
  const hooks = file => JSON.parse(fs.readFileSync(file, 'utf8')).hooks;
  install();
  // Simulate the event lists before the native worker and turn failure hooks were added.
  for (const [i, file] of files.entries()) {
    const old = hooks(file);
    delete old.SubagentStart;
    delete old.SubagentStop;
    if (i === 0) { delete old.StopFailure; delete old.Interrupt; }
    fs.writeFileSync(file, JSON.stringify({ hooks: old }));
  }
  install();

  const guide = fs.readFileSync(path.join(ROOT, 'docs/installation.md'), 'utf8').replaceAll('\r\n', '\n');
  const table = guide.split('**Events installed**')[1].trimStart().split('\n\n')[0];
  const rows = table.split('\n').slice(2).map(row => row.split('|').map(cell => cell.trim()));
  for (const [i, file] of files.entries()) {
    const expected = rows.filter(row => row[i + 2] === 'yes').map(row => row[1].replaceAll('`', ''));
    assert.deepEqual(Object.keys(hooks(file)).sort(), expected.sort(), path.basename(file));
  }
});

test('burst: 300 concurrent hook events keep state consistent', async (t) => {
  const H = await startHub();
  t.after(() => H.stop()); // a failed assertion must not leave the hub running
  await H.hook('claude', 'burst', 'SessionStart', { source: 'startup' });
  await H.hook('claude', 'burst', 'UserPromptSubmit', { prompt: 'go' });
  await Promise.all(Array.from({ length: 300 }, (_, i) => H.hook('claude', 'burst', 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: `/f/${i}` }, tool_use_id: `t${i}` })));
  const s = (await H.api('/api/sessions/claude:burst')).body;
  assert.equal(s.toolCalls, 300); assert.equal(s.status, 'working');
  assert.ok(s.messages.length <= 400);
  assert.ok(s.messages.some((m) => m.kind === 'user'), 'conversation survives tool eviction');
  await H.hook('claude', 'burst', 'Stop', { last_assistant_message: 'done' });
  await sleep(400); // store debounce
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(H.tmp, 'hub', 'state.db'), { readOnly: true });
  try {
    assert.equal(JSON.parse(db.prepare('SELECT data FROM sessions WHERE id = ?').get('claude:burst').data).toolCalls, 300);
    assert.equal(db.prepare('SELECT count(*) AS c FROM messages WHERE session_id = ? AND kind = ?').get('claude:burst', 'tool').c, 300, 'every tool event archived, none evicted');
  } finally { db.close(); }
  assert.ok(!fs.existsSync(path.join(H.tmp, 'hub', 'state.json')), 'no JSON state file is written any more');
});

test('inlineHooks: every lifecycle event, quoted paths, async where expected', async () => {
  const { inlineHooks } = await import('../../server/transport/adapters.mjs');
  const cx = inlineHooks('codex', '/some dir/hook-client.mjs');
  assert.deepEqual(Object.keys(cx).sort(), ['Interrupt', 'PostToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'SubagentStart', 'SubagentStop', 'UserPromptSubmit']);
  assert.match(cx.Stop[0].hooks[0].command, /"\/some dir\/hook-client.mjs" codex$/);
  assert.equal(cx.PostToolUse[0].hooks[0].async, true); assert.equal(cx.SessionEnd[0].hooks[0].timeout, 3);
  const cl = inlineHooks('claude', '/x/hook-client.mjs');
  assert.deepEqual(Object.keys(cl).sort(), ['Interrupt', 'PostToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'StopFailure', 'SubagentStart', 'SubagentStop', 'UserPromptSubmit']);
  assert.equal(cl.StopFailure[0].hooks[0].async, undefined, 'a failed turn is reported before the CLI moves on'); assert.match(cl.SessionStart[0].hooks[0].command, / claude$/);
  assert.deepEqual(Object.keys(cl).filter((e) => e.startsWith('Subagent')).sort(), ['SubagentStart', 'SubagentStop']);
  const managed = inlineHooks('claude', '/x/hook-client.mjs', '/x/mailbox.mjs', { managed: true });
  assert.equal(managed.SubagentStop[0].hooks.length, 1, 'no mailbox poller on a child lifecycle event'); assert.match(managed.SubagentStop[0].hooks[0].command, / claude --managed$/);
});

test('managed Claude hooks suppress inherited copies only for the assigned session, including mailbox wakeups', async t => {
  const { createServer } = await import('node:http');
  const received = [];
  const server = createServer((req, res) => {
    let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => {
      received.push({ path: req.url, body: raw && JSON.parse(raw) });
      res.end(JSON.stringify(req.url.startsWith('/mailbox/') ? { text: 'peer message' } : { decision: 'block', reason: 'peer instruction' }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = { AGENTHUB_URL: `http://127.0.0.1:${server.address().port}`, AGENTHUB_MANAGED_HOOK_SESSION: 'managed' };
  for (const hook_event_name of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd']) {
    const input = JSON.stringify({ session_id: 'managed', hook_event_name });
    const before = received.length;
    const [inherited, own] = await Promise.all([run('hook-client.mjs', ['claude'], { input, env }), run('hook-client.mjs', ['claude', '--managed'], { input, env })]);
    assert.equal(inherited.out, ''); assert.equal(inherited.code, 0);
    assert.match(own.out, /peer instruction/); assert.equal(received.length, before + 1);
  }
  for (const input of [{ session_id: 'nested', hook_event_name: 'SessionStart' }, { session_id: 'managed', hook_event_name: 'Notification' }]) {
    assert.match((await run('hook-client.mjs', ['claude'], { input: JSON.stringify(input), env })).out, /peer instruction/);
  }
  const input = JSON.stringify({ session_id: 'managed', hook_event_name: 'Stop' }), before = received.length;
  assert.equal((await run('mailbox.mjs', ['claude'], { input, env })).code, 0);
  assert.equal(received.length, before);
  const wake = await run('mailbox.mjs', ['claude', '--managed'], { input, env });
  assert.equal(wake.code, 2); assert.equal(wake.err, 'peer message');
  assert.equal(received.length, before + 1);
});
