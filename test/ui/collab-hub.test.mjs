// The UI against a real, disposable hub: one exchange between a Codex chat and a Claude Desktop chat, read
// with the UI's own loader, views and actions. And the mock the browser tests run on: it must send what the hub sends,
// field for field, or those tests prove nothing about the hub. No provider runs; `claude`, `codex` and `gh` are stubs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHub, makeRepo, freePort, sleep } from '../helpers.mjs';
import { text } from './collab-env.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const realFetch = globalThis.fetch;
const { st } = await import('../../ui/lib/store.js');
const { loadState, loadSession, applyLiveEvent } = await import('../../ui/lib/ops.js');
const { lastLine } = await import('../../ui/lib/message.js');
const { allCollaborations, sessionCollaborations, collaborationsActions: act } = await import('../../ui/views/collaborations.js');
const { renderConversations } = await import('../../ui/views/conversations.js');

const ASKER = 'codex:019a5b10-0000-7000-8000-00000000c0de', DESK = 'claude:5e55a1d0-0000-4000-8000-00000000de5c';
const TASK = 'Review the address form.\n\nWatch the **postal code** rules.';
let H, root, credential, repo, commit, mock, mockBase;
const events = []; // the hub's own `collab` events
const stream = new AbortController();

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-collab-ui-')));
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  for (const name of ['claude', 'codex', 'gh']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, 'hub', 'mcp'), { recursive: true });
  credential = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(home, 'hub', 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 }); // what `agenthub mcp install` writes
  repo = makeRepo(path.join(root, 'repo'));
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  H = await startHub({ home, env: { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin` } });
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(ROOT, 'ui', 'mock', 'server.mjs'), '--port', String(port), '--still'], { stdio: 'ignore' });
  mockBase = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await realFetch(`${mockBase}/healthz`)).ok) break; } catch { /* not yet */ } await sleep(100); }
  globalThis.fetch = (url, opts) => realFetch(String(url).startsWith('/') ? H.base + url : url, opts);
  (async () => {
    const res = await realFetch(`${H.base}/events`, { signal: stream.signal });
    let buf = '';
    for await (const chunk of res.body) {
      buf += Buffer.from(chunk).toString();
      for (let end; (end = buf.indexOf('\n\n')) >= 0; buf = buf.slice(end + 2)) {
        const part = buf.slice(0, end);
        if (/^event: collab$/m.test(part)) events.push(JSON.parse(part.match(/^data: (.*)$/m)[1]));
      }
    }
  })().catch(() => { /* closed in after() */ });
});
after(async () => {
  stream.abort();
  mock?.kill('SIGKILL');
  await H?.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

const PROOF = /"(agenthub-proof:[A-Za-z0-9_.-]+)"/;
const proofIn = (r) => PROOF.exec(JSON.stringify(r.body).replace(/\\"/g, '"'))?.[1];
const hook = (id, ev, extra = {}) => { const [agent, sid] = id.split(/:(.*)/s); return H.hook(agent, sid, ev, { cwd: repo, ...(id === DESK ? { hub_env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_HOST_SESSION_ID: 'local_1' } } : {}), ...extra }); };
/** A call as the MCP bridge makes it: the client credential and the calling session's proof. */
const as = async (proof, p, body) => {
  const r = await realFetch(`${H.base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}`, 'x-agenthub-proof': proof }, body: JSON.stringify({ requestId: crypto.randomUUID(), ...body }) });
  const answer = await r.json();
  assert.equal(r.status, 200, JSON.stringify(answer));
  return answer;
};
const find = (id) => st.sessions.find((s) => s.id === id);
const section = (id) => text(sessionCollaborations(find(id)));
const conversation = async (id) => { st.route = { view: 'conversations', id }; await loadSession(id); return String(renderConversations()); };
/** Open the exchange as a click does, and wait for its text. */
const exchange = async (id, assignmentId) => { act['toggle-collab']({ dataset: { id: assignmentId } }); section(id); await sleep(200); const said = section(id); act['toggle-collab']({ dataset: { id: assignmentId } }); return said; };

test('one real exchange, from the request to the owner\'s release', async () => {
  const asker = proofIn(await hook(ASKER, 'SessionStart', { source: 'startup' }));
  await hook(DESK, 'SessionStart', { source: 'startup' });
  await H.api(`/api/sessions/${DESK}/name`, { name: 'Copy pass' });
  await H.api(`/api/sessions/${ASKER}/name`, { name: 'Checkout form' });
  await loadState();
  assert.equal(String(allCollaborations()), '', 'nothing to show, nothing shown');

  const { assignmentId, deliveryId } = await as(asker, '/api/collab/assignments', { target: { name: 'Copy pass' }, role: 'review', task: TASK, code: { repo, branch: 'main', base: 'main', commit } });
  await loadState();
  assert.match(text(allCollaborations()), /1 open 1 needs you Checkout form .* asked Copy pass Claude Desktop · 5e55a1d0 Needs a turn/);
  assert.match(section(DESK), /asked by Checkout form .*Review the address form\..*Request waits for this conversation\. Send any message in "Copy pass" in Claude Desktop/);

  assert.equal(lastLine(find(DESK).lastMessage), 'Request from Checkout form', 'lists name the message and its sender, not the start of the hub header');

  // The Desktop chat closes: the way back is its app, and the message keeps waiting for the same session id.
  await hook(DESK, 'SessionEnd', { reason: 'other' });
  await loadState();
  const closed = section(ASKER);
  assert.match(closed, /asked Copy pass Claude Desktop · 5e55a1d0 Reopen in Claude Desktop/);
  assert.match(closed, /Request waits for Copy pass\. Open "Copy pass" \(5e55a1d0\) in the Claude Desktop sidebar/);
  assert.doesNotMatch(String(sessionCollaborations(find(ASKER))) + await conversation(DESK), /claude --resume/);
  const waits = await conversation(DESK);
  assert.match(text(waits.slice(waits.indexOf('class="outbox"')).split('</ul>')[0]), /Request from Checkout form Review the address form\. Watch the postal code rules\.$/, 'the outbox names the sender and shows its words');

  // Opening it again is no delivery yet, and the row says so. The listener that starts with it wakes it with what waited.
  await hook(DESK, 'SessionStart', { source: 'resume' });
  await loadState();
  assert.match(section(ASKER), /asked Copy pass Claude Desktop · 5e55a1d0 Needs a turn .*Request waits for Copy pass\./);
  const woken = await (await realFetch(`${H.base}/mailbox/${encodeURIComponent(DESK)}?wait=5000`)).json();
  assert.match(woken.text, /Review the address form\./);
  await hook(DESK, 'UserPromptSubmit', { prompt: woken.text }); // the CLI starts a turn with the text its listener brought
  await loadState();
  assert.match(section(ASKER), /Delivered, awaiting acknowledgement/);
  // Its own conversation shows the other session's words, and the hub's lines around them folded away and labelled.
  const markup = await conversation(DESK);
  const row = markup.slice(markup.indexOf('msg-collab'));
  const [body, folded] = [row.slice(0, row.indexOf('<details')), row.slice(row.indexOf('<details'), row.indexOf('</details>'))].map(text);
  assert.match(body, /^.*Request from .*Checkout form.*Review the address form\. Watch the postal code rules\.$/);
  assert.doesNotMatch(body, /Folder of this request|Code: repository|agenthub session/);
  assert.match(folded, /Delivery header .*\[agenthub session\] Delivery sd.*Folder of this request: .*Code: repository/);

  // It answers only in its own chat, then that chat closes. Nothing waits any more, and the row says who has to do what.
  await hook(DESK, 'Stop', { last_assistant_message: 'Two remarks.' });
  await loadState();
  assert.match(section(ASKER), /Turn ended without a result .*Request still needs a result from Copy pass, whose turn ended\./);
  await hook(DESK, 'SessionEnd', { reason: 'prompt_input_exit' });
  await loadState();
  assert.equal(st.collaborations[0].waiting, null);
  assert.match(section(ASKER), /1 needs you asked Copy pass Claude Desktop · 5e55a1d0 Reopen in Claude Desktop .*Request still needs a result from Copy pass, which is closed\. To go on, reopen it in Claude Desktop/);
  assert.match(section(DESK), /Request still needs a result from this conversation, which is closed\./);
  const again = await hook(DESK, 'SessionStart', { source: 'resume' });
  await hook(DESK, 'UserPromptSubmit', { prompt: 'Send what you found with AgentHub' });

  // It answers. A blocker asks for an answer and is none itself.
  const desk = proofIn(again);
  await as(desk, `/api/collab/assignments/${assignmentId}/messages`, { kind: 'blocker', replyTo: deliveryId, text: 'Which countries?' });
  await loadState();
  const said = await exchange(ASKER, assignmentId);
  assert.match(said, /Blocker waits for this conversation/);
  assert.match(said, /Request from Checkout form Acknowledged sd\w+ Review the address form\. Watch the postal code rules\. Queued [^·]+ · Delivered \S+ via mailbox wake-up · Acknowledged/);
  assert.match(said, /Blocker from Copy pass Queued replies to request sd\w+ .* Which countries\?/);
  assert.match(said, new RegExp(`Branch main.*Base main.*Commit ${commit.slice(0, 7)}`));

  // The blocker arrives, and an update after it asks for nothing: the row still shows what needs an answer.
  await hook(ASKER, 'UserPromptSubmit', { prompt: 'Look at your messages' });
  await as(desk, `/api/collab/assignments/${assignmentId}/messages`, { kind: 'update', text: 'I read the rules meanwhile.' });
  await loadState();
  assert.match(section(ASKER), /Blocker needs an answer .*Update waits for this conversation\..* The blocker it was handed before still needs an answer\./);

  // The hub's own event brings the same state as its next answer.
  await sleep(100);
  const listed = st.collaborations;
  st.collaborations = [];
  applyLiveEvent('collab', events.at(-1));
  assert.deepEqual(st.collaborations, listed);

  // The owner ends it here: what waited is taken back, in the recipient's outbox and timeline too.
  act['collab-release']({ dataset: { id: assignmentId } });
  assert.equal(await act['collab-release-confirm'](st.ui.dialog), true);
  assert.equal(st.ui.toasts.at(-1).text, 'Released. 1 message withdrawn before delivery.');
  await loadState();
  assert.match(section(ASKER), /^Collaborations 1 released/);
  const after = await conversation(ASKER);
  assert.match(text(after.slice(after.indexOf('msg-collab'))), /Update from .*withdrawn/);
  assert.equal(st.details[ASKER].data.outbox.length, 0);
});

test('the mock the browser tests run on sends the same fields as the hub', async () => {
  const get = async (base, p) => (await realFetch(`${base}${p}`)).json();
  const keys = (o) => Object.keys(o).sort();
  const [hub, fake] = await Promise.all([get(H.base, '/api/state'), get(mockBase, '/api/state')]);
  const detail = async (base, state) => get(base, `/api/collab/assignments/${state.collaborations[0].id}`);
  const [a, b] = await Promise.all([detail(H.base, hub), detail(mockBase, fake)]);
  assert.deepEqual(keys(fake.collaborations[0]), keys(hub.collaborations[0]), 'an assignment in a list');
  assert.deepEqual(keys(b), keys(a), 'an assignment with its exchange');
  assert.deepEqual(keys(b.target), keys(a.target), 'a party');
  assert.deepEqual(keys(b.deliveries[0]), keys(a.deliveries[0]), 'a message');
  assert.deepEqual(keys(events[0].assignment), keys(hub.collaborations[0]), 'the event carries what the list has');
  const waits = fake.collaborations.find((x) => x.waiting).waiting;
  assert.deepEqual(keys(waits), keys(events.findLast((e) => e.assignment.waiting).assignment.waiting), 'a wait');
  for (const k of ['app', 'reach', 'identity', 'collab']) assert.deepEqual(keys(fake.sessions[0][k]), keys(hub.sessions[0][k]), k);
  const rows = async (base, id) => (await get(base, `/api/sessions/${encodeURIComponent(id)}`)).messages.filter((m) => m.kind === 'collab');
  const [real, mocked] = [await rows(H.base, DESK), await rows(mockBase, fake.collaborations.find((x) => x.last.kind === 'result').target.id)];
  assert.deepEqual(keys(mocked[0].meta), keys(real[0].meta), 'the archived message names its assignment the same way');
  const release = async (base, id) => (await realFetch(`${base}/api/collab/assignments/${id}/release`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'again' }) })).json();
  assert.deepEqual(keys(await release(mockBase, fake.collaborations.at(-1).id)), keys(await release(H.base, a.id)), 'a release receipt');
});

test('a release says what is known of a message that the listener of a Claude conversation took: on its way, and not with Codex', async () => {
  const reader = 'claude:5e55a1d1-0000-4000-8000-00000000de5c';
  const asker = proofIn(await hook(ASKER, 'UserPromptSubmit', { prompt: 'Ask the reader too.' }));
  await hook(reader, 'SessionStart', { source: 'startup' });
  const listener = realFetch(`${H.base}/mailbox/${encodeURIComponent(reader)}?wait=8000`);
  await sleep(100);
  const { assignmentId, state, transport } = await as(asker, '/api/collab/assignments', { target: { id: reader }, role: 'review', task: TASK });
  const { text: taken } = await (await listener).json();
  assert.match(taken, /Review the address form\./);
  assert.deepEqual([state, transport], ['queued', 'mailbox'], 'its app has the text, and no turn began with it');

  await loadState();
  act['collab-release']({ dataset: { id: assignmentId } });
  const { requestId } = st.ui.dialog.data;
  assert.equal(await act['collab-release-confirm'](st.ui.dialog), true);
  assert.equal(st.ui.toasts.at(-1).text, 'Released. 1 message was already on its way and may still arrive.');

  // The turn begins after all. The same release now counts nothing as open.
  await hook(reader, 'UserPromptSubmit', { prompt: taken });
  const { body } = await H.api(`/api/collab/assignments/${assignmentId}/release`, { requestId });
  assert.deepEqual([body.replayed, body.withdrawn, body.inCodexQueue, body.unconfirmed], [true, 0, 0, 0]);
});
