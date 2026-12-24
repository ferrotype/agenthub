// When a message from another session counts as delivered (server/core/handoff.mjs; docs/api.md: Session collaboration):
// once it was read. A hook client that left, a listener whose process ends without another turn, and a hub that stops in
// the middle of an answer leave it neither lost nor handed over twice. Real hubs, the installed hook scripts, and real
// processes as the apps.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHub, sleep } from '../helpers.mjs';

const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks');
const HEADER = /\[agenthub session\] Delivery (sd[0-9a-f]{10}) \(/g;
const headers = (v) => [...(typeof v === 'string' ? v : JSON.stringify(v?.body ?? v ?? '')).matchAll(HEADER)].map((m) => m[1]);
const eventually = async (check, ms = 7000) => { const until = Date.now() + ms; for (;;) { const got = await check(); if (got || Date.now() > until) return got; await sleep(40); } };

const started = new Set(); const worlds = []; let root;
/** A running process that stands for an app's CLI. */
const newProcess = () => { const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); started.add(p); return p; };
const kill = (p) => new Promise((resolve) => { if (p.exitCode !== null || p.signalCode !== null) return resolve(); p.once('exit', resolve); p.kill('SIGKILL'); });
/** What a hook script reports besides the event: the app and the process it runs in. */
const from = (p, app = 'claude-desktop') => ({ CLAUDE_CODE_ENTRYPOINT: app, ...(p ? { CLAUDE_PID: String(p.pid) } : {}) });

/** A hub with a home of its own, one session that writes to others, and conversations for it to reach. */
async function world(name) {
  const w = { home: path.join(root, name, 'hub-home'), folder: path.join(root, name, 'work'), bin: path.join(root, name, 'bin'), codexFails: path.join(root, name, 'codex-fails'), codexCalls: path.join(root, name, 'codex-calls'), cut: path.join(root, name, 'cut-at'), none: path.join(root, name, 'none') };
  worlds.push(w);
  for (const dir of [w.folder, w.bin, w.none, path.join(w.home, 'hub', 'mcp')]) fs.mkdirSync(dir, { recursive: true });
  // `codex queue` takes a moment, then fails while the marker file is there. Its calls are recorded.
  fs.writeFileSync(path.join(w.bin, 'codex'), `#!${process.execPath}\nconst fs = require('node:fs'); const argv = process.argv.slice(2);\nif (argv[0] !== 'queue') process.exit(1);\nconst fails = fs.existsSync(${JSON.stringify(w.codexFails)});\nsetTimeout(() => { fs.appendFileSync(${JSON.stringify(w.codexCalls)}, JSON.stringify({ fails, argv }) + '\\n'); process.exit(fails ? 1 : 0); }, fails ? 600 : 0);\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(w.bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  // The hub is killed at one exact point of the next answer that carries a message, when `cut-at` names one.
  fs.writeFileSync(path.join(w.bin, 'cut.mjs'), `import fs from 'node:fs'; import http from 'node:http';
const file = ${JSON.stringify(w.cut)}; const { end } = http.ServerResponse.prototype;
http.ServerResponse.prototype.end = function (body, ...rest) {
  const at = typeof body === 'string' && body.includes('[agenthub session] Delivery ') && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (!at) return end.call(this, body, ...rest);
  fs.rmSync(file);
  if (at === 'after') end.call(this, body, ...rest); else if (at === 'in the middle of') this.write(body.slice(0, 20));
  process.kill(process.pid, 'SIGKILL');
};\n`);
  const credential = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(path.join(w.home, 'hub', 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 });
  let H, proof;
  w.boot = async () => { H = w.H = await startHub({ home: w.home, port: H?.port, env: { PATH: [w.bin, '/usr/bin', '/bin'].join(path.delimiter), NODE_OPTIONS: `--import=${path.join(w.bin, 'cut.mjs')}` } }); return H; };
  w.died = () => new Promise((resolve) => { const { child } = H; if (child.signalCode !== null || child.exitCode !== null) resolve(); else child.once('exit', resolve); });
  await w.boot();
  proof = /"(agenthub-proof:[A-Za-z0-9_.-]+)"/.exec((await H.hook('claude', 'sender', 'SessionStart', { source: 'startup', cwd: w.folder })).body.hookSpecificOutput.additionalContext)[1];

  const collab = async (p, body) => { const r = await fetch(`${H.base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}`, 'x-agenthub-proof': proof }, body: JSON.stringify({ requestId: crypto.randomUUID(), ...body }) }); assert.equal(r.status, 200, await r.clone().text()); return r.json(); };
  w.assign = (to, more = {}) => collab('/api/collab/assignments', { target: { id: to.sid }, role: 'review', task: 'Look at the change', ...more });
  w.followUp = (a, text = 'And this') => collab(`/api/collab/assignments/${a.assignmentId}/messages`, { kind: 'follow-up', text });
  w.state = async (a, i = 0) => { const d = (await H.api(`/api/collab/assignments/${a.assignmentId}`)).body.deliveries[i]; return [d.state, d.transport]; };

  /** One conversation, in a process of its own. */
  let n = 0;
  w.chat = (agent = 'claude') => {
    const id = `${name}-${(n += 1)}`; const c = { id, sid: `${agent}:${id}`, proc: newProcess() };
    c.hook = (event, extra = {}, p = c.proc, app) => H.hook(agent, id, event, { cwd: w.folder, ...(agent === 'claude' ? { hub_env: from(p, app) } : {}), ...extra });
    c.start = (source = 'startup', p, app) => c.hook('SessionStart', { source }, p, app);
    c.prompt = (text = 'go on', p, app) => c.hook('UserPromptSubmit', { prompt: text }, p, app);
    c.stop = (p, app) => c.hook('Stop', { last_assistant_message: 'done' }, p, app);
    c.end = (p, app) => c.hook('SessionEnd', { reason: 'other' }, p, app);
    c.view = async () => (await H.api(`/api/sessions/${c.sid}`)).body;
    /** An installed hook script as the CLI runs it. → { code, text }: what it printed for the CLI. */
    c.script = (file, input, p = c.proc) => {
      const child = spawn(process.execPath, [path.join(HOOKS, file), 'claude'], { env: { PATH: process.env.PATH, HOME: w.none, AGENTHUB_HOME: w.none, AGENTHUB_URL: H.base, ...from(p) }, stdio: ['pipe', 'pipe', 'pipe'] });
      started.add(child); let text = ''; for (const out of [child.stdout, child.stderr]) out.on('data', (d) => { text += d; });
      child.stdin.end(JSON.stringify({ session_id: id, cwd: w.folder, permission_mode: 'default', ...input }));
      child.done = new Promise((resolve) => child.on('exit', (code) => resolve({ code, text })));
      return child;
    };
    /** Its listener: exit code 2 with the text on stderr wakes the conversation. */
    c.listen = (p) => c.script('mailbox.mjs', { hook_event_name: 'SessionStart' }, p);
    c.listening = async (p) => { const l = c.listen(p); assert.ok(await eventually(async () => (await c.view()).mailbox), 'its listener is there'); return l; };
    /** A hook whose client is gone once the event was sent, before the hub answers. The hub handles it all the same. */
    c.leaves = (input) => new Promise((resolve) => {
      const req = http.request(`${H.base}/hook/claude`, { method: 'POST', headers: { 'content-type': 'application/json' } }); req.on('error', () => {}); req.on('close', resolve);
      req.end(JSON.stringify({ session_id: id, cwd: w.folder, transcript_path: path.join(H.tmp, 'nope.jsonl'), permission_mode: 'default', model: 'test', hub_env: from(c.proc), ...input }), () => req.destroy());
    });
    return c;
  };
  return w;
}
before(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-handoff-'))); });
after(async () => { for (const p of started) p.kill('SIGKILL'); await Promise.all(worlds.map((w) => w.H?.stop())); fs.rmSync(root, { recursive: true, force: true }); });

describe('on its way into a conversation', { concurrency: true }, () => {
  let w; before(async () => { w = await world('ways'); });

  test('what a listener takes is delivered when the turn it causes begins, and only then', async () => {
    const c = w.chat(); await c.start(); const l = await c.listening();
    const sent = w.assign(c);
    const { code, text } = await l.done;
    assert.deepEqual([code, headers(text).length], [2, 1], 'exit 2 wakes the conversation with the text');
    const id = headers(text)[0];
    const v = await c.view();
    assert.deepEqual([v.pendingCount, v.outbox.map((it) => [it.linkDeliveryId, it.taken.by, it.taken.pid]), v.messages.find((m) => m.meta?.linkDeliveryId === id).deliveredAt ?? null], [1, [[id, 'mailbox', c.proc.pid]], null]);
    assert.deepEqual(headers(await c.prompt(text)), [], 'that turn has it already');
    const a = await sent;
    assert.deepEqual([a.deliveryId, a.state, a.transport], [id, 'delivered', 'mailbox'], 'the sender hears that the turn began');
    assert.deepEqual([await w.state(a), (await c.view()).pendingCount], [['delivered', 'mailbox'], 0]);
    assert.deepEqual([headers(await c.stop()), headers(await c.prompt())], [[], []], 'exactly once');
  });

  for (const ending of ['killed', 'closed', 'replaced', 'another process prompts']) test(`a process that ends without a turn (${ending}) leaves it waiting, in its old place; the chat gets it once afterwards`, async () => {
    const c = w.chat(); await c.start(); const l = await c.listening();
    const a = await w.assign(c); // waits for the turn, which never begins
    assert.deepEqual([a.state, a.transport, (await l.done).code], ['queued', 'mailbox', 2]);
    const second = await w.followUp(a);
    assert.deepEqual([second.state, second.transport], ['queued', 'outbox-at-stop']);
    const next = newProcess();
    if (ending === 'killed') { await kill(c.proc); assert.ok(await eventually(async () => (await c.view()).status === 'ended'), 'the hub sees that the process is gone'); }
    else if (ending === 'closed') await c.end();
    if (ending === 'killed' || ending === 'closed') {
      const v = await c.view();
      assert.deepEqual([v.status, v.outbox.map((it) => [it.linkDeliveryId, it.taken ?? null]), v.reach.key], ['ended', [[a.deliveryId, null], [second.deliveryId, null]], 'reopen']);
      assert.deepEqual(await w.state(a), ['queued', 'outbox-next-prompt']);
    }
    if (ending !== 'another process prompts') {
      assert.deepEqual(headers(await c.start('resume', next)), [], 'a start begins no turn');
      const woken = await c.listen(next).done;
      assert.deepEqual([woken.code, headers(woken.text)], [2, [a.deliveryId, second.deliveryId]]);
      await c.prompt(woken.text, next);
    } else assert.deepEqual(headers(await c.prompt('hello', next)), [a.deliveryId, second.deliveryId]);
    assert.deepEqual([await w.state(a), (await w.state(a, 1))[0]], [['delivered', ending === 'another process prompts' ? 'outbox-next-prompt' : 'mailbox'], 'delivered']);
    assert.deepEqual([headers(await c.stop(next)), headers(await c.prompt('more', next))], [[], []], 'exactly once');
  });

  for (const how of ['stop', 'prompt']) test(`a wake whose prompt hook was lost, or that the CLI adds to the next turn, counts as read by that turn (${how})`, async () => {
    const c = w.chat(); await c.start(); const l = await c.listening();
    const a = await w.assign(c); await l.done;
    assert.deepEqual(headers(how === 'stop' ? await c.stop() : await c.prompt('typed by the user')), []);
    assert.deepEqual(await w.state(a), ['delivered', 'mailbox']);
  });

  test('a listener that left takes nothing', async () => {
    const c = w.chat(); await c.start(); await kill(await c.listening());
    assert.ok(await eventually(async () => !(await c.view()).mailbox));
    const a = await w.assign(c);
    assert.deepEqual([a.state, a.transport, a.reach.key], ['queued', 'outbox-next-prompt', 'turn']);
    assert.deepEqual(headers(await c.prompt()), [a.deliveryId]);
  });

  test('a listener whose process was killed still polls, and stands for nothing', async () => {
    const c = w.chat(); await c.start(); const orphan = await c.listening(); await kill(c.proc);
    const a = await w.assign(c);
    assert.deepEqual([a.state, a.transport, a.reach.key === 'now'], ['queued', 'outbox-next-prompt', false]);
    assert.ok(await eventually(async () => (await c.view()).status === 'ended'));
    assert.deepEqual(await orphan.done, { code: 0, text: '' }, 'and it ends');
  });

  test('a listener of a process that was replaced takes nothing; the one of the newer process does', async () => {
    const c = w.chat(); await c.start(); const old = await c.listening(); const next = newProcess();
    await c.start('resume', next);
    const a = await w.assign(c);
    assert.deepEqual([a.state, a.transport, (await c.view()).mailbox], ['queued', 'outbox-next-prompt', false]);
    assert.equal((await fetch(`${w.H.base}/mailbox/${encodeURIComponent(c.sid)}?wait=1000&pid=${c.proc.pid}`)).status, 410);
    assert.deepEqual(headers((await c.listen(next).done).text), [a.deliveryId]);
    await kill(old);
  });

  test('a listener that does not say whose it is (installed before this) works as it did', async () => {
    const c = w.chat(); await c.start(); const poll = fetch(`${w.H.base}/mailbox/${encodeURIComponent(c.sid)}?wait=5000`).then((r) => r.json());
    assert.ok(await eventually(async () => (await c.view()).mailbox));
    const sent = w.assign(c); const { text } = await poll; await c.prompt(text);
    assert.deepEqual([(await sent).state, headers(text)], ['delivered', [(await sent).deliveryId]]);
  });

  test('a hook client that leaves before its answer: the same event again gets it', async () => {
    const c = w.chat(); await c.start(); const a = await w.assign(c); const event = { hook_event_name: 'UserPromptSubmit', prompt: 'first', hub_event_id: crypto.randomUUID() };
    await c.leaves(event);
    assert.ok(await eventually(async () => (await c.view()).outbox[0]?.taken?.by === 'hook'), 'handled, and nobody read it yet');
    assert.equal((await w.state(a))[0], 'queued');
    const { hook_event_name: name, ...same } = event;
    assert.deepEqual(headers(await c.hook(name, same)), [a.deliveryId]);
    assert.deepEqual([(await w.state(a))[0], headers(await c.hook(name, same)), headers(await c.stop())], ['delivered', [a.deliveryId], []], 'one event has one answer, and no other hook carries it');
  });

  for (const next of ['stop', 'prompt']) test(`a hook client that leaves for good: the next hook (${next}) carries it, and a late repetition does not`, async () => {
    const c = w.chat(); await c.start(); const a = await w.assign(c); const lost = { prompt: 'lost', hub_event_id: crypto.randomUUID() };
    await c.leaves({ hook_event_name: 'UserPromptSubmit', ...lost });
    assert.ok(await eventually(async () => (await c.view()).outbox[0]?.taken));
    assert.deepEqual(headers(await c[next]()), [a.deliveryId]);
    assert.deepEqual(headers(await c.hook('UserPromptSubmit', lost)), []);
    assert.deepEqual([(await w.state(a))[0], headers(await c.stop())], ['delivered', []]);
  });

  test('a Stop hook that leaves for good: the turn does not go on, and the open listener gets the message', async () => {
    const c = w.chat(); await c.start(); await c.prompt(); const a = await w.assign(c); const l = c.listen();
    await c.leaves({ hook_event_name: 'Stop', last_assistant_message: 'done', hub_event_id: crypto.randomUUID() });
    const { text } = await l.done; await c.prompt(text);
    assert.deepEqual([headers(text), await w.state(a)], [[a.deliveryId], ['delivered', 'mailbox']]);
  });

  test('a Desktop chat opened in a terminal does not get what waits for the app; the app gets it once', async () => {
    const c = w.chat(); await c.start(); await c.end(); await kill(c.proc);
    const a = await w.assign(c);
    const cli = newProcess(); const app = newProcess();
    assert.deepEqual(headers(await c.start('resume', cli, 'cli')), []);
    const l = await c.listening(cli);
    assert.deepEqual(headers(await c.prompt('typed there', cli, 'cli')), []);
    const b = await w.followUp(a);
    const v = await c.view();
    assert.deepEqual([await w.state(a), await w.state(a, 1), v.reach.key, v.reach.label, v.reach.command], [['queued', 'held-terminal'], ['queued', 'held-terminal'], 'reopen', 'Reopen in Claude Desktop', null]);
    assert.match(v.reach.next, /opened in a terminal last.*in the Claude Desktop sidebar/);
    assert.deepEqual(headers(await c.stop(cli, 'cli')), []);
    // The owner's note is no message from another session: it goes on as before.
    await w.H.api(`/api/sessions/${c.sid}/send`, { text: 'NOTE-FROM-OWNER' });
    const note = await l.done; assert.match(note.text, /^NOTE-FROM-OWNER/); assert.deepEqual(headers(note.text), []);
    await c.end(cli, 'cli'); await kill(cli);
    await c.start('resume', app);
    const woken = await c.listen(app).done; await c.prompt(woken.text, app);
    assert.deepEqual([headers(woken.text), await w.state(a), await w.state(a, 1)], [[a.deliveryId, b.deliveryId], ['delivered', 'mailbox'], ['delivered', 'mailbox']]);
  });

  test('messages to a Codex thread keep their order when `codex queue` fails', async () => {
    const c = w.chat('codex'); await c.hook('SessionStart', { source: 'startup' });
    fs.writeFileSync(w.codexFails, '');
    const a = await w.assign(c); assert.equal(a.state, 'queued');
    const first = w.followUp(a, 'one'); await sleep(200); const second = await w.followUp(a, 'two');
    const ids = [a.deliveryId, (await first).deliveryId, second.deliveryId];
    assert.deepEqual((await c.view()).outbox.map((it) => it.linkDeliveryId), ids);
    // The next one joins them: they go in one submission, oldest first.
    fs.rmSync(w.codexFails);
    const last = await w.followUp(a, 'three');
    assert.deepEqual([last.state, last.transport], ['submitted', 'codex-queue']);
    const call = fs.readFileSync(w.codexCalls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
    assert.deepEqual([call.fails, headers(call.argv.at(-1))], [false, [...ids, last.deliveryId]]);
  });
});

describe('when the hub is killed', { concurrency: true }, () => {
  // Before the answer is written, with a part of it out, and once all of it is with the client. A hook that did not get
  // its answer asks again, or reports that it gave up; a listener polls again. The next hub gives it the message then,
  // and to nobody a second time.
  for (const at of ['before', 'in the middle of', 'after']) test(`${at} the answer that carries a message: it arrives once`, { timeout: 45_000 }, async () => {
    const w = await world(`cut-${at[0]}`);
    /** `go` gets an answer that ends the hub. `client`: it is over before the next hub is there. */
    const cut = async (go, { client = false } = {}) => { fs.writeFileSync(w.cut, at); const asked = go(); await w.died(); assert.equal(fs.existsSync(w.cut), false); if (client) await asked; await w.boot(); return asked; };
    const once = async (c, a) => assert.deepEqual([(await w.state(a))[0], (await c.view()).pendingCount, headers(await c.stop()), headers(await c.prompt())], ['delivered', 0, [], []]);

    // The same event again.
    const c = w.chat(); await c.start(); const a = await w.assign(c); const event = { prompt: 'first', hub_event_id: crypto.randomUUID() };
    const first = await cut(() => c.hook('UserPromptSubmit', event).then((r) => r, () => null)); // it repeats the event as the installed script does
    if (at === 'after') assert.equal(headers(first).length, 1);
    assert.deepEqual(headers(headers(first).length ? first : await c.hook('UserPromptSubmit', event)), [a.deliveryId]);
    await once(c, a);

    // The installed script gives up on a prompt before the next hub is there, and says so with its next event.
    const d = w.chat(); await d.start(); const b = await w.assign(d);
    const { text } = await cut(() => d.script('hook-client.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'first' }).done, { client: true });
    const next = await d.script('hook-client.mjs', { hook_event_name: 'Stop', last_assistant_message: 'done' }).done;
    assert.deepEqual([headers(text), headers(next.text)], at === 'after' ? [[b.deliveryId], []] : [[], [b.deliveryId]]);
    await once(d, b);

    // The report can come with an event of any conversation, and the next hub may be killed as well: the message still waits.
    if (at === 'before') {
      const x = w.chat(); await x.start(); const y = await w.assign(x);
      await cut(() => x.script('hook-client.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'first' }).done, { client: true });
      const z = w.chat(); await z.script('hook-client.mjs', { hook_event_name: 'SessionStart', source: 'startup' }).done;
      await kill(w.H.child); await w.boot();
      assert.deepEqual([(await x.view()).pendingCount, headers(await x.stop())], [1, [y.deliveryId]]);
      await once(x, y);
    }

    // A Stop: the script asks again for a few seconds.
    const e = w.chat(); await e.start(); await e.prompt(); const f = await w.assign(e);
    const stop = await cut(() => e.script('hook-client.mjs', { hook_event_name: 'Stop', last_assistant_message: 'done' }).done);
    assert.deepEqual([JSON.parse(stop.text).decision, headers(stop.text)], ['block', [f.deliveryId]]);
    await once(e, f);

    // A listener. What it takes counts once its turn begins.
    const g = w.chat(); await g.start(); const l = await g.listening();
    const sent = w.assign(g).catch(() => null); // its sender's call ends with that hub
    await cut(() => sent); const woken = await l.done;
    const v = await g.view(); const [it] = v.outbox;
    assert.deepEqual([woken.code, headers(woken.text), v.outbox.length, it.taken.by], [2, [it.linkDeliveryId], 1, 'mailbox']);
    assert.deepEqual(headers(await g.prompt(woken.text)), []);
    assert.deepEqual([(await g.view()).pendingCount, headers(await g.stop()), headers(await g.prompt())], [0, [], []]);
  });

  test('with what a listener took: it stays taken while that process lives, and waits again when it does not', async () => {
    const w = await world('taken');
    const c = w.chat(); await c.start(); const l = await c.listening(); const d = w.chat(); await d.start(); const m = await d.listening();
    const [a, b] = await Promise.all([w.assign(c), w.assign(d)]); const { text } = await l.done; await m.done;
    await kill(w.H.child); await kill(d.proc); await w.boot();
    assert.deepEqual([(await c.view()).outbox.map((it) => it.taken?.pid), (await d.view()).outbox.map((it) => it.taken ?? null)], [[c.proc.pid], [null]]);
    assert.deepEqual([headers(await c.prompt(text)), await w.state(a)], [[], ['delivered', 'mailbox']]);
    const next = newProcess(); await d.start('resume', next);
    assert.deepEqual(headers((await d.listen(next).done).text), [b.deliveryId]);
  });
});
