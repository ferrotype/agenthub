// Independent end-to-end acceptance of collaboration between existing sessions (docs/session-collaboration.md).
// Each chat here has only what a real conversation has: the installed hook scripts (hooks/hook-client.mjs and
// hooks/mailbox.mjs, run as the provider would run them) and the stdio MCP bridge (mcp/agenthub-mcp.mjs), one process
// shared by every chat. The hub is disposable. No provider runs: `claude`, `codex` and `gh` on the hub's PATH are stubs
// that record every call, so a silent CLI fallback fails the test that caused it. The owner API is used to set a scene
// (mute, start a run) and to read state for assertions; no message of an exchange travels through it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startHub, makeRepo, sleep } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK_CLIENT = path.join(ROOT, 'hooks', 'hook-client.mjs');
const MAILBOX = path.join(ROOT, 'hooks', 'mailbox.mjs');
const BRIDGE = path.join(ROOT, 'mcp', 'agenthub-mcp.mjs');

// ------------------------------------------------------------------ what the tests bind to: names live here only
const T = { find: 'agenthub_session_find', assign: 'agenthub_session_assign', send: 'agenthub_session_send', release: 'agenthub_session_release', receive: 'agenthub_agent_receive', acknowledge: 'agenthub_agent_acknowledge', status: 'agenthub_agent_status', enroll: 'agenthub_agent_enroll' };
/** The session-bound proof a hook or a delivered message carries (always in double quotes), and the coordinator ticket beside it. */
const PROOF_RE = /"(agenthub-proof:[A-Za-z0-9_.-]+)"/g;
const TICKET_RE = /agenthub-bootstrap:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;
/** The fixed first line of every delivered collaboration message. */
const HEADER_RE = /\[agenthub session\] Delivery (sd[0-9a-f]{10}) \(([a-z-]+)\) from "([^"]*)" \((claude|codex) ([^)\s]+)\) under assignment (sa[0-9a-f]{10}), role ([^.]+)\./g;
const headers = (text) => [...String(text).matchAll(HEADER_RE)].map((m) => ({ id: m[1], kind: m[2], from: m[3], provider: m[4], shortId: m[5], assignmentId: m[6], role: m[7] }));
const proofsIn = (text) => [...String(text).matchAll(PROOF_RE)].map((m) => m[1]);
const idOf = (x) => (x && typeof x === 'object' ? x.id : x);
const sorted = (a) => [...a].sort();

// ------------------------------------------------------------------ owned state (AGENTS.md: Development cleanup)
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-named-sessions-acceptance-'))); // real paths: the hub reports folders resolved
const inventory = { task: 'named-sessions-acceptance', root, liveHubUsed: false, liveProvidersUsed: false, paths: [], processes: [], sessions: [], cleanup: 'Close the bridges, stop the recorded hubs, pollers and stand-in app processes, then remove this exact root. KEEP_TEST_STATE=1 keeps the root for reading.' };
const record = () => { try { fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify(inventory, null, 2)); } catch { /* the root is going away */ } };
const own = (pid, what) => { if (pid) { inventory.processes.push({ pid, what }); record(); } return pid; };
record();
const fixtures = new Set();
after(async () => {
  for (const fx of [...fixtures]) await fx.close();
  if (!process.env.KEEP_TEST_STATE) fs.rmSync(root, { recursive: true, force: true });
});

/** The environment a hook script or the bridge gets: nothing of the developer's own hub, everything inside the fixture. */
const cleanEnv = (extra) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^AGENT_?HUB_/.test(k) && !/^CLAUDE_/.test(k))), ...extra });

// ------------------------------------------------------------------ the hub, its recording CLI stubs and the bridge
/** A provider CLI that only records how it was called. `codex queue` succeeds when the fixture has a Codex queue. */
const STUB = (cli, log, queue) => `#!${process.execPath}\nconst argv = process.argv.slice(2);\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ bin: ${JSON.stringify(cli)}, argv }) + '\\n');\nprocess.exit(${cli === 'codex' && queue ? "argv[0] === 'queue' ? 0 : 1" : '1'});\n`;
/** Calls the hub may make without reaching any conversation: model discovery and the Codex thread catalog. */
const HARMLESS = (c) => c.bin === 'gh' || (c.argv.length === 1 && /^--(help|version)$/.test(c.argv[0])) || (c.bin === 'codex' && c.argv[0] === 'app-server');

async function fixture(name, { codexQueue = false } = {}) {
  const home = path.join(root, name);
  const hubHome = path.join(home, 'hub');
  fs.mkdirSync(path.join(hubHome, 'mcp'), { recursive: true });
  const credential = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(hubHome, 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 }); // what `agenthub mcp install` writes
  const bin = path.join(home, 'cli-bin');
  const cliLog = path.join(home, 'cli-calls.jsonl');
  fs.mkdirSync(bin, { recursive: true });
  for (const cli of ['claude', 'codex', 'gh']) fs.writeFileSync(path.join(bin, cli), STUB(cli, cliLog, codexQueue), { mode: 0o755 });
  const hubEnv = { PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` };
  inventory.paths.push(home); record();

  const fx = { name, home, hubHome, credential, cliLog, chats: [], H: null, mcp: null, repo: makeRepo(path.join(home, 'repo')) };
  fx.commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).trim();
  const boot = async (port) => { fx.H = await startHub({ home, env: hubEnv, port }); own(fx.H.child.pid, `hub ${name}`); return fx.H; };
  await boot();
  fx.base = fx.H.base;
  /** Stop the hub and start it again on the same port and home, as a restart of the service does. */
  fx.restart = async () => { const { port } = fx.H; await fx.H.stop(); await boot(port); };
  fx.api = (...a) => fx.H.api(...a);
  fx.state = async () => (await fx.H.api('/api/state')).body;
  fx.session = async (c) => (await fx.H.api(`/api/sessions/${encodeURIComponent(idOf(c.sid || c))}`)).body;
  fx.public = async (c) => (await fx.state()).sessions.find((s) => s.id === c.sid);
  /** An assignment with its deliveries, as the owner reads it. */
  fx.assignment = async (id) => { const r = await fx.H.api(`/api/collab/assignments/${id}`); assert.equal(r.status, 200, `the owner reads assignment ${id}: ${JSON.stringify(r.body)}`); return r.body; };
  /** The collaboration messages archived in a chat's own conversation: what was handed to it, by delivery id. */
  fx.collabArchive = async (c) => {
    const r = await fx.H.api(`/api/sessions/${encodeURIComponent(c.sid)}/messages?limit=200`);
    return r.body.items.filter((m) => m.meta?.type === 'collab').map((m) => m.meta.linkDeliveryId);
  };
  /** What the bridge's own credential may do over HTTP, without a tool: the boundary of a conversation's reach. */
  fx.asClient = async (p, { method = 'GET', body } = {}) => {
    const r = await fetch(`${fx.base}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  };

  // One bridge process for every chat of the fixture, as one installed MCP server serves several conversations.
  const transport = new StdioClientTransport({ command: process.execPath, args: [BRIDGE, '--home', hubHome], env: cleanEnv({ AGENTHUB_URL: fx.base, HOME: fx.H.fakeHome }), stderr: 'pipe' });
  fx.mcp = new Client({ name: 'named-sessions-acceptance', version: '1' });
  await fx.mcp.connect(transport);
  own(transport.pid, `bridge ${name}`);
  fx.call = async (tool, args) => {
    const r = await fx.mcp.callTool({ name: tool, arguments: args });
    return { error: !!r.isError, body: r.structuredContent ?? JSON.parse(r.content[0].text) };
  };

  fx.cliCalls = () => { try { return fs.readFileSync(cliLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  /** The provider CLI calls that reach a conversation: starting, resuming or queueing onto one. */
  fx.cliReach = () => fx.cliCalls().filter((c) => !HARMLESS(c));
  fx.assertNoCli = (why = 'no provider CLI reaches a conversation') => assert.deepEqual(fx.cliReach(), [], why);
  /** Nothing of the footprint may change by looking: sessions, their queues and archives, assignments, runs, agents. */
  fx.footprint = async () => {
    const st = await fx.state();
    return JSON.stringify({ sessions: st.sessions.map((s) => [s.id, s.status, s.pendingCount, s.messageCount, !!s.muted, s.collab || null]).sort(), collaborations: st.collaborations || [], runs: st.runs.map((r) => [r.id, r.status, r.step]), agents: (await fx.api('/api/agents')).body.items.length });
  };
  /** A proof must never rest anywhere: not in a public view, an archive row (a recorded tool call included), a delivery row or the database file. */
  fx.assertNoProofStored = async (assignmentIds = []) => {
    const proofs = [...new Set(fx.chats.flatMap((c) => c.proofs))];
    assert.ok(proofs.length, 'the scenario saw at least one proof');
    const views = [['/api/state', JSON.stringify(await fx.state())]];
    for (const c of fx.chats) {
      views.push([`session view of "${c.title}"`, JSON.stringify(await fx.session(c))]);
      const page = (await fx.api(`/api/sessions/${encodeURIComponent(c.sid)}/messages?limit=200`)).body;
      for (const m of page.items) views.push([`archived ${m.kind} message ${m.id} of "${c.title}" (${String(m.text).slice(0, 60)})`, JSON.stringify(m)]);
    }
    for (const id of assignmentIds) views.push([`assignment ${id}`, JSON.stringify(await fx.assignment(id))]);
    for (const f of ['state.db', 'state.db-wal']) { try { views.push([f, fs.readFileSync(path.join(hubHome, f)).toString('latin1')]); } catch { /* no WAL right now */ } }
    const found = views.filter(([, text]) => proofs.some((p) => text.includes(p))).map(([where]) => where);
    assert.deepEqual(found, [], 'a proof is stored or published');
  };
  fx.close = async () => {
    if (!fixtures.delete(fx)) return;
    for (const c of fx.chats) c.dispose();
    try { await fx.mcp.close(); } catch { /* already closed */ }
    try { fs.writeFileSync(path.join(home, 'hub.log'), fx.H.log()); } catch { /* reading aid only */ }
    await fx.H.stop();
  };
  fixtures.add(fx);
  return fx;
}

// ------------------------------------------------------------------ a chat: hooks as the provider fires them
let chatSeq = 0;
/**
 * An existing conversation, as the hub can know one: a session id, a folder, the app it runs in and the hooks that app
 * fires. `app: 'desktop'` reports what Claude Desktop reports (entrypoint, host session id, a registry entry with the
 * chat's title); Claude sends no turn ids, Codex does. Nothing here answers on its own: the test plays the model, with
 * the proof it last saw (`proof`) and everything the hub ever put in front of it (`seen`). With `toolHooks` the chat
 * also reports each tool call to its PostToolUse hook, arguments included, as a provider does.
 */
function chat(fx, { agent = 'claude', title, app = 'desktop', cwd = fx.repo, model = agent === 'claude' ? 'claude-fable-5-2' : 'gpt-5.6', id = crypto.randomUUID(), toolHooks = false } = {}) {
  const n = ++chatSeq;
  const c = { agent, id, sid: `${agent}:${id}`, title, cwd, app, model, hostSessionId: agent === 'claude' && app === 'desktop' ? `local_${crypto.randomUUID()}` : null, proc: null, poller: null, turn: 0, transcript: path.join(fx.home, `transcript-${n}.jsonl`), proof: null, proofs: [], seen: [], unread: [] };
  inventory.sessions.push(c.sid); record();
  const registryFile = () => path.join(fx.H.fakeHome, '.claude', 'sessions', `${c.proc.pid}.json`);
  const env = () => cleanEnv({
    AGENTHUB_URL: fx.base, AGENTHUB_HOME: fx.hubHome, HOME: fx.H.fakeHome,
    AGENTHUB_MAILBOX_TOTAL_SECONDS: '120', AGENTHUB_MAILBOX_RETRY_SECONDS: '30',
    ...(agent === 'claude' ? { CLAUDE_PID: String(c.proc.pid), CLAUDE_CODE_ENTRYPOINT: c.app === 'desktop' ? 'claude-desktop' : 'cli', ...(c.app === 'desktop' ? { CLAUDE_CODE_HOST_SESSION_ID: c.hostSessionId } : {}) } : {}),
  });
  /** Run the installed hook client for one event and return what the provider would read from its stdout. */
  const fire = (event, extra = {}) => new Promise((resolve, reject) => {
    assert.ok(c.proc, `${c.sid}: no app process; open() the chat first`);
    const child = spawn(process.execPath, [HOOK_CLIENT, agent], { env: env(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`${event} hook of ${c.sid} exited ${code}: ${err}`));
      try { resolve(out.trim() ? JSON.parse(out) : {}); } catch { reject(new Error(`${event} hook of ${c.sid} printed no JSON: ${out.slice(0, 200)}`)); }
    });
    child.stdin.end(JSON.stringify({ session_id: id, cwd, hook_event_name: event, transcript_path: c.transcript, permission_mode: 'default', model, ...extra }));
  });
  /** The model reads `text`: it now knows the newest proof in it. */
  c.see = (text) => { if (text) { c.seen.push(text); const found = proofsIn(text); if (found.length) { c.proof = found.at(-1); c.proofs.push(...found); } } return text || ''; };
  const context = (out) => c.see(out?.hookSpecificOutput?.additionalContext || '');
  const stopPoller = () => { const p = c.poller; c.poller = null; if (p && p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL'); };

  /** The app has this conversation loaded: its process, its registry entry (Claude) and its SessionStart. → hook context */
  c.open = async (source = 'startup') => {
    if (!c.proc) {
      c.proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)', `stand-in-app-${n}`], { stdio: 'ignore' });
      own(c.proc.pid, `stand-in app process of ${c.sid}`);
      if (agent === 'claude') fs.writeFileSync(registryFile(), JSON.stringify({ pid: c.proc.pid, sessionId: id, cwd, status: 'idle', name: title, entrypoint: c.app === 'desktop' ? 'claude-desktop' : 'cli', hostSessionId: c.app === 'desktop' ? c.hostSessionId : undefined, updatedAt: Date.now() }));
    }
    return context(await fire('SessionStart', { source, ...(title ? { session_title: title } : {}) }));
  };
  /** The model lost its context inside the same process (SessionStart with source "compact"): it remembers nothing. → hook context */
  c.compact = async () => { c.proof = null; return context(await fire('SessionStart', { source: 'compact', ...(title ? { session_title: title } : {}) })); };
  /** A person typed `text` (or, for Codex, a queued entry started a turn with it). → what the hub adds to that prompt */
  c.prompt = async (text) => { c.turn += 1; return context(await fire('UserPromptSubmit', { prompt: text, ...(agent === 'codex' ? { turn_id: `turn-${n}-${c.turn}` } : {}) })); };
  /** The turn ends with `text` as its final message. → the hook's decision; { decision: 'block', reason } continues the turn */
  c.stop = async (text, { continued = false } = {}) => { const d = await fire('Stop', { last_assistant_message: text, stop_hook_active: continued, ...(agent === 'codex' ? { turn_id: `turn-${n}-${c.turn}` } : {}) }); if (d?.reason) c.see(d.reason); return d; };
  /** A whole turn nobody else takes part in. → { context, decision } */
  c.say = async (promptText, replyText) => { const ctx = await c.prompt(promptText); const decision = await c.stop(replyText); return { context: ctx, decision }; };
  /**
   * Idle with the mailbox poller Claude starts after SessionStart and Stop (asyncRewake); resolves once the hub has the
   * poll. `woken` resolves with the text the session is woken with, or null when the poller ended quietly.
   */
  c.idle = async () => {
    // A poller that is replaced is gone before its successor polls; wait until the hub let go of the old poll.
    if (c.poller && !c.poller.ended) { stopPoller(); await eventually(async () => !(await fx.public(c))?.mailbox, 3000); }
    stopPoller();
    const child = spawn(process.execPath, [MAILBOX, agent], { env: env(), stdio: ['pipe', 'ignore', 'pipe'] });
    own(child.pid, `mailbox poller of ${c.sid}`);
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const poller = { child, woken: null, ended: false };
    // A wake starts a turn, and the CLI fires that turn's prompt hook with the text that woke it. A chat whose app
    // process is gone starts no turn: the text went to a listener and nobody read it (`unread`).
    poller.woken = new Promise((resolve) => child.on('close', async (code) => {
      poller.ended = true;
      if (code !== 2) return resolve(null);
      if (!c.proc) { c.unread.push(err); return resolve(null); }
      const text = c.see(err);
      c.turn += 1;
      try { context(await fire('UserPromptSubmit', { prompt: text })); } catch { /* the app went away meanwhile */ }
      resolve(text);
    }));
    child.stdin.end(JSON.stringify({ session_id: id, hook_event_name: 'Stop' }));
    c.poller = poller;
    // Either the hub now holds the poll, or it answered at once with what was waiting for this chat.
    assert.ok(await eventually(async () => poller.ended || (await fx.public(c))?.mailbox), `the hub took the mailbox poll of ${c.sid}`);
    return poller;
  };
  /** The text the poller wakes this chat with within `ms`, or null. */
  c.woken = (ms = 5000) => Promise.race([c.poller.woken, sleep(ms).then(() => null)]);
  /**
   * Everything that reaches this chat when it is next looked at: a mailbox wake if one comes, else the context of
   * its next prompt. → that text
   */
  c.nextArrival = async (promptText, ms = 1500) => (c.poller ? await c.woken(ms) : null) ?? await c.prompt(promptText);
  /** The same conversation is now observed from another interface (a terminal attempt on a Desktop chat's id). */
  c.observedFrom = (app) => { c.app = app; if (agent === 'claude' && c.proc) fs.writeFileSync(registryFile(), JSON.stringify({ pid: c.proc.pid, sessionId: id, cwd, status: 'idle', name: title, entrypoint: app === 'desktop' ? 'claude-desktop' : 'cli', hostSessionId: app === 'desktop' ? c.hostSessionId : undefined, updatedAt: Date.now() })); };
  /** The conversation was closed, or its app quit: SessionEnd, no process, no registry entry, no poller. */
  c.close = async (reason = 'other') => {
    stopPoller();
    await fire('SessionEnd', { reason });
    if (agent === 'claude') fs.rmSync(registryFile(), { force: true });
    c.proc.kill('SIGKILL'); c.proc = null;
  };
  /** The app process is killed: no SessionEnd reaches the hub, and its listener, a process of its own, lives a moment longer. */
  c.crash = () => { c.proc.kill('SIGKILL'); c.proc = null; };
  c.dispose = () => { stopPoller(); if (c.proc) { try { if (agent === 'claude') fs.rmSync(registryFile(), { force: true }); } catch { /* the home is going away */ } c.proc.kill('SIGKILL'); c.proc = null; } };
  /** Call a tool as this chat, proving who it is with the proof it last saw. */
  let toolSeq = 0;
  c.tool = async (name, args = {}) => {
    const sent = { ...(c.proof ? { proof: c.proof } : {}), ...args };
    const r = await fx.call(name, sent);
    if (toolHooks && c.proc) await fire('PostToolUse', { tool_name: `mcp__agenthub__${name}`, tool_input: sent, tool_response: JSON.stringify(r.body), tool_use_id: `toolu_${n}_${++toolSeq}`, ...(agent === 'codex' ? { turn_id: `turn-${n}-${c.turn}` } : {}) });
    return r;
  };
  /** How often a delivery was put in front of this chat, over every channel. */
  c.times = (deliveryId) => headers(c.seen.join('\n')).filter((h) => h.id === deliveryId).length;
  fx.chats.push(c);
  return c;
}

/** Wait for `read()` to return something truthy; the last value either way. */
async function eventually(read, ms = 8000) {
  const t0 = Date.now(); let last;
  for (;;) { last = await read(); if (last || Date.now() - t0 > ms) return last; await sleep(60); }
}
/** The body of a tool call that must succeed. */
async function ok(call) { const r = await call; assert.equal(r.error, false, `expected success: ${JSON.stringify(r.body)}`); return r.body; }
/** The body of a tool call that must be refused with one of `codes`. */
async function refused(call, ...codes) { const r = await call; assert.equal(r.error, true, `expected ${codes.join(' or ')}: ${JSON.stringify(r.body)}`); assert.ok(codes.includes(r.body.code), `expected ${codes.join(' or ')}, got ${r.body.code}: ${r.body.error}`); return r.body; }
const TERMINAL_COMMAND = /\b(claude\s+(--resume|-r|-c|--continue)\b|codex\s+(resume|exec)\b)/;

// ------------------------------------------------------------------ the ground the feature stands on
test('existing chats stay independent: no enrollment, no flow, no provider CLI, and the bridge credential cannot read a partner', async () => {
  const fx = await fixture('independent');
  try {
    const a = chat(fx, { title: 'Checkout redesign' }); const b = chat(fx, { title: 'Checkout review' });
    await a.open(); await b.open();
    const first = await a.say('Refactor the cart totals.', 'Totals refactored; tests pass.');
    assert.equal(first.decision.decision, undefined, 'a turn nobody routed ends without a continuation');
    const other = await b.say('Summarise the open pull requests.', 'Three are open.');
    assert.doesNotMatch(other.context + JSON.stringify(other.decision), /Totals refactored|cart totals/, 'one chat never receives another chat\'s turn');

    const st = await fx.state();
    for (const c of [a, b]) {
      const s = st.sessions.find((x) => x.id === c.sid);
      assert.ok(s, `${c.sid} is known from its hooks`);
      assert.equal(s.entrypoint, 'claude-desktop'); assert.equal(s.hostSessionId, c.hostSessionId);
      assert.equal(s.agentId ?? null, null, 'a plain chat is no agent'); assert.equal(s.run, null); assert.equal(s.pendingCount, 0);
    }
    assert.equal(st.sessions.length, 2, 'no session was created beside the two chats');
    assert.deepEqual(st.runs, [], 'no flow run exists');
    assert.deepEqual((await fx.api('/api/agents')).body.items, [], 'no coordinator or worker record exists');

    // A conversation reaches the hub only through tools: the bridge credential alone reads no session, transcript or archive.
    for (const p of [`/api/sessions/${encodeURIComponent(b.sid)}`, `/api/sessions/${encodeURIComponent(b.sid)}/transcript`, `/api/sessions/${encodeURIComponent(b.sid)}/messages`, '/api/state']) {
      const r = await fx.asClient(p);
      assert.equal(r.status, 403, `${p} answered ${r.status} to the bridge credential`); assert.equal(r.body.code, 'client_scope');
    }
    assert.equal((await fx.asClient(`/api/sessions/${encodeURIComponent(b.sid)}/send`, { method: 'POST', body: { text: 'crossing' } })).status, 403);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ finding and choosing
test('lookup changes nothing; one name on three chats sends nothing until an id is chosen; a unique name is assigned in one call', async () => {
  const fx = await fixture('lookup');
  try {
    const a = chat(fx, { title: 'Field app planning' });
    const NAME = 'Fișa Teren prototype review';
    const parent = chat(fx, { title: NAME }); const fork1 = chat(fx, { title: NAME, model: 'claude-opus-5-6' }); const fork2 = chat(fx, { title: NAME, model: 'claude-opus-5-6' });
    const billing = chat(fx, { title: 'Billing export' });
    const same = [parent, fork1, fork2];
    for (const c of [a, ...same, billing]) await c.open();
    for (const c of [...same, billing]) await c.idle();
    await a.prompt(`Use the Claude session "${NAME}" to review this branch.`);
    assert.ok(a.proof, 'a real prompt of a plain chat carries a session-bound proof');
    assert.deepEqual((await fx.api('/api/agents')).body.items, [], 'the proof enrolled nobody');

    const before = await fx.footprint();
    const found = await ok(a.tool(T.find, { name: 'fișa teren' }));
    assert.equal(found.total, 3, 'the name matches as a case-insensitive substring');
    assert.deepEqual(sorted(found.items.map((x) => x.id)), sorted(same.map((c) => c.sid)), 'a fork is its own candidate');
    for (const item of found.items) {
      const c = same.find((x) => x.sid === item.id);
      assert.equal(item.name, NAME); assert.equal(item.provider, 'claude'); assert.equal(item.model, c.model); assert.equal(item.self, false);
      assert.ok(item.shortId && c.id.startsWith(item.shortId.replace(/^claude:/, '')) && item.shortId.length < c.sid.length, `a short id of ${c.sid}: ${item.shortId}`);
      assert.equal(fs.realpathSync(item.cwd), fs.realpathSync(fx.repo)); assert.equal(item.branch, 'main'); assert.ok(item.project);
      assert.ok(Number.isFinite(item.lastActivityAt), 'last activity is a time');
      assert.equal(item.app.kind, 'desktop'); assert.equal(item.reach.key, 'now', 'an idle chat with a live mailbox can take a message now');
      assert.equal(item.identity.state, 'confirmed'); assert.deepEqual(item.assignments, []);
    }
    assert.equal(new Set(found.items.map((x) => x.shortId)).size, 3, 'short ids tell the three apart');
    assert.equal((await ok(a.tool(T.find, { name: 'fișa teren', provider: 'codex' }))).total, 0);
    const me = await ok(a.tool(T.find, { name: 'field app' }));
    assert.equal(me.items.length, 1); assert.equal(me.items[0].id, a.sid); assert.equal(me.items[0].self, true);
    assert.equal((await ok(a.tool(T.find, { id: billing.sid }))).items[0].name, 'Billing export');
    assert.equal(await fx.footprint(), before, 'lookup alone changed nothing');

    // The name is not enough: nothing is stored or sent, and the caller gets what it needs to choose.
    const ambiguous = await refused(a.tool(T.assign, { target: { name: NAME }, role: 'review', task: 'Review the branch.', requestId: 'by-name' }), 'ambiguous_target');
    assert.deepEqual(sorted(ambiguous.candidates.map((x) => x.id)), sorted(same.map((c) => c.sid)));
    for (const k of ['shortId', 'project', 'branch', 'model', 'lastActivityAt']) assert.ok(ambiguous.candidates.every((x) => x[k] != null), `every candidate carries ${k}`);
    await refused(a.tool(T.assign, { target: { id: a.sid }, role: 'review', task: 'Review the branch.', requestId: 'self' }), 'self_target');
    await refused(a.tool(T.assign, { target: { id: `claude:${crypto.randomUUID()}` }, role: 'review', task: 'Review the branch.', requestId: 'nobody' }), 'unknown_session');
    await refused(a.tool(T.assign, { target: { name: 'Fișa Teren' }, role: 'review', task: 'Review the branch.', requestId: 'partial-name' }), 'unknown_session');
    await sleep(300);
    assert.equal(await fx.footprint(), before, 'refused assignments stored and sent nothing');
    for (const c of same) assert.equal(c.poller.child.exitCode, null, `${c.sid} was not woken`);

    // The chosen fork, by the id the caller was shown (the short form is for people: it addresses nothing); then a unique exact name in one call.
    const chosen = found.items.find((x) => x.id === fork2.sid);
    assert.ok((await refused(a.tool(T.assign, { target: { id: chosen.shortId }, role: 'review', task: 'Review the branch.', requestId: 'by-short-id' }), 'unknown_session')).candidates.some((x) => x.id === fork2.sid));
    assert.equal(await fx.footprint(), before, 'a short id stored and sent nothing');
    const r = await ok(a.tool(T.assign, { target: { id: chosen.id }, role: 'review', task: 'Review the branch.', requestId: 'by-id' }));
    assert.equal(r.target.id, fork2.sid); assert.match(r.assignmentId, /^sa[0-9a-f]{10}$/); assert.match(r.deliveryId, /^sd[0-9a-f]{10}$/);
    assert.equal(r.state, 'delivered'); assert.equal(r.transport, 'mailbox');
    const text = await fork2.woken();
    assert.deepEqual(headers(text).map((h) => [h.id, h.kind, h.from, h.assignmentId, h.role]), [[r.deliveryId, 'request', 'Field app planning', r.assignmentId, 'review']]);
    const one = await ok(a.tool(T.assign, { target: { name: 'Billing export' }, role: 'implement', task: 'Export the March invoices.', requestId: 'by-unique-name' }));
    assert.equal(one.target.id, billing.sid); assert.equal(one.state, 'delivered');
    assert.equal(headers(await billing.woken())[0]?.id, one.deliveryId);
    await sleep(300);
    for (const c of [parent, fork1]) { assert.equal(c.poller.child.exitCode, null, `${c.sid} was not woken`); assert.equal((await fx.public(c)).pendingCount, 0); assert.deepEqual(await fx.collabArchive(c), []); }
    const after = await ok(a.tool(T.find, { name: 'fișa teren' }));
    assert.deepEqual(after.items.find((x) => x.id === fork2.sid).assignments.map((x) => [x.id, x.role, x.state]), [[r.assignmentId, 'review', 'open']], 'a candidate lists its current assignments');
    assert.equal((await fx.state()).sessions.length, 5, 'no session was created');
    fx.assertNoCli();
  } finally { await fx.close(); }
});

test('a request for another folder, or for a commit the target cannot read, is refused with both sides named; the corrected request goes through under the same id', async () => {
  const fx = await fixture('folder');
  try {
    const a = chat(fx, { title: 'Schema work' }); const b = chat(fx, { title: 'Schema helper' });
    await a.open(); await b.open(); await b.idle();
    await a.prompt('Have "Schema helper" add the index in my checkout, then review my other checkout.');
    const elsewhere = makeRepo(path.join(fx.home, 'other-checkout'));
    fs.writeFileSync(path.join(elsewhere, 'only-here.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: elsewhere });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'only here'], { cwd: elsewhere });
    const foreign = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: elsewhere, encoding: 'utf8' }).trim();
    // In the shared checkout: a branch that stayed behind, and a newer commit that only the current branch has.
    const current = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['branch', 'stayed-behind'], { cwd: fx.repo });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'newer'], { cwd: fx.repo });
    const newer = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).trim();

    const before = await fx.footprint();
    const request = { target: { name: 'Schema helper' }, role: 'implement', task: 'Add the index to the orders table.', requestId: 'folder-1' };
    const mismatch = await refused(a.tool(T.assign, { ...request, cwd: elsewhere }), 'folder_mismatch');
    assert.deepEqual([mismatch.requested, mismatch.reported], [elsewhere, fx.repo], 'the refusal shows the folder asked for and the one the target reports');
    const unreadable = await refused(a.tool(T.assign, { target: { name: 'Schema helper' }, role: 'review', task: 'Review the other checkout.', requestId: 'commit-1', code: { repo: elsewhere, branch: 'main', base: 'main', commit: foreign } }), 'commit_inaccessible');
    assert.deepEqual([unreadable.commit, unreadable.folder], [foreign, fx.repo], 'the refusal names the commit and the folder it cannot be read from');
    // A commit the target can read, under a branch that does not have it, a branch that does not exist, or a name that can move: the reviewer would be told something untrue.
    const review = { target: { name: 'Schema helper' }, role: 'review', task: 'Review my branch.' };
    const offBranch = await refused(a.tool(T.assign, { ...review, requestId: 'code-1', code: { repo: fx.repo, branch: 'stayed-behind', base: current, commit: newer } }), 'code_mismatch');
    assert.deepEqual([offBranch.field, offBranch.value, offBranch.folder], ['commit', newer, fx.repo], 'the refusal says which value does not fit, and where it was looked up');
    const noBranch = await refused(a.tool(T.assign, { ...review, requestId: 'code-2', code: { repo: fx.repo, branch: 'never-made', base: current, commit: newer } }), 'code_mismatch');
    assert.deepEqual([noBranch.field, noBranch.value, noBranch.folder], ['branch', 'never-made', fx.repo]);
    const moving = await refused(a.tool(T.assign, { ...review, requestId: 'code-3', code: { repo: fx.repo, branch: current, base: current, commit: current } }), 'code_mismatch');
    assert.deepEqual([moving.field, moving.value], ['commit', current], 'a branch name is no commit');
    const otherRepo = await refused(a.tool(T.assign, { ...review, requestId: 'code-4', code: { repo: 'someone/else', branch: current, base: current, commit: newer } }), 'code_mismatch');
    assert.deepEqual([otherRepo.field, otherRepo.value], ['repo', 'someone/else']);
    await sleep(300);
    assert.equal(await fx.footprint(), before, 'no refusal stored or sent anything');
    assert.equal(b.poller.child.exitCode, null, 'the target was not woken');

    // The caller corrects the folder. The refusal did not use up the request id.
    const r = await ok(a.tool(T.assign, { ...request, cwd: mismatch.reported }));
    assert.deepEqual([r.target.id, r.state, r.replayed], [b.sid, 'delivered', false]);
    const woke = await b.woken();
    assert.deepEqual(headers(woke).map((h) => [h.id, h.role]), [[r.deliveryId, 'implement']]);
    assert.ok(woke.includes(fx.repo), 'the request names the working folder');
    assert.equal((await fx.assignment(r.assignmentId)).cwd, fx.repo);
    assert.equal((await fx.state()).collaborations.length, 1, 'one assignment exists');
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ the exchange
test('two chats that never enrolled exchange a request, an unsolicited blocker, a result and a follow-up across a hub restart, each exactly once', async () => {
  const fx = await fixture('exchange');
  try {
    const a = chat(fx, { title: 'Checkout implementation', toolHooks: true }); const b = chat(fx, { title: 'Checkout review', model: 'claude-opus-5-6', toolHooks: true });
    await a.open(); await b.open(); await b.idle();
    await a.prompt('Use the Claude session "Checkout review" to review this branch. Ask it to flag blockers as it goes. Keep implementing while it reviews.');
    const TASK = 'Review branch feature/totals against main. Flag blockers as you find them.';
    const request = { target: { name: 'Checkout review' }, role: 'review', task: TASK, requestId: 'assign-1', code: { repo: fx.repo, branch: 'main', base: 'main', commit: fx.commit } };
    const r = await ok(a.tool(T.assign, request));
    assert.equal(r.target.id, b.sid); assert.equal(r.target.name, 'Checkout review'); assert.equal(r.target.app.kind, 'desktop');
    assert.equal(r.state, 'delivered'); assert.equal(r.transport, 'mailbox'); assert.equal(r.replayed, false);
    assert.equal(r.replyChannel.state, 'unverified', 'a target that never called a tool is not reported as a complete two-way assignment'); assert.ok(r.replyChannel.note, 'and the receipt says what is missing');

    const woke = await b.woken();
    const [h] = headers(woke);
    assert.deepEqual([h.id, h.kind, h.from, h.provider, h.assignmentId, h.role], [r.deliveryId, 'request', 'Checkout implementation', 'claude', r.assignmentId, 'review']);
    assert.match(woke, /not by the user/i, 'the delivery says it carries no user authority');
    assert.match(woke, /Reply with agenthub_session_send \(assignmentId "sa[0-9a-f]{10}", replyTo "sd[0-9a-f]{10}", kind question \| update \| blocker \| follow-up \| result\)\./, 'a request says how to reply');
    for (const part of [TASK, fx.repo, fx.commit]) assert.ok(woke.includes(part), `the request names ${part}`);
    assert.ok(b.proof && b.proof !== a.proof, 'the request hands the idle target its own reply capability');

    // A lost answer: the same request again changes nothing; a changed one under that id is refused; other words under a new id find the open assignment.
    const again = await ok(a.tool(T.assign, request));
    assert.deepEqual([again.assignmentId, again.deliveryId, again.replayed], [r.assignmentId, r.deliveryId, true]);
    await refused(a.tool(T.assign, { ...request, task: `${TASK} And the docs.` }), 'request_mismatch');
    const reworded = await ok(a.tool(T.assign, { target: { id: b.sid }, role: 'review', task: 'Please review my totals branch.', requestId: 'assign-2' }));
    assert.deepEqual([reworded.assignmentId, reworded.existing], [r.assignmentId, true], 'a second assignment to the same target returns the open one');

    // The reviewer volunteers a blocker while the caller is still working: it waits for the caller's turn boundary.
    const BLOCKER = 'Blocker: cart totals double-count the shipping discount.';
    const blocker = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'blocker-1', kind: 'blocker', text: BLOCKER }));
    assert.equal(idOf(blocker.to), a.sid); assert.equal(blocker.kind, 'blocker'); assert.equal(blocker.state, 'queued'); assert.equal(blocker.reach.key, 'busy');
    const first = await a.stop('Totals refactored; I keep implementing.');
    assert.equal(first.decision, 'block', 'the blocker continues the caller\'s turn');
    assert.deepEqual(headers(first.reason).map((x) => [x.id, x.kind, x.from]), [[blocker.deliveryId, 'blocker', 'Checkout review']]);
    assert.ok(first.reason.includes(BLOCKER));
    const ack = await ok(a.tool(T.acknowledge, { deliveryId: blocker.deliveryId }));
    assert.equal(ack.state, 'acknowledged'); assert.equal((await ok(a.tool(T.acknowledge, { deliveryId: blocker.deliveryId }))).replayed, true);

    await fx.restart();

    // Both keep the proof they had: neither gets a new prompt in the middle of its turn.
    const REVIEW = 'Review: one blocker (shipping discount), two notes. Details follow.';
    const result = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'result-1', kind: 'result', replyTo: r.deliveryId, text: REVIEW }));
    assert.equal(result.kind, 'result'); assert.equal(idOf(result.replyTo), r.deliveryId); assert.equal(result.state, 'queued');
    assert.deepEqual(await b.stop('Review posted.'), {}, 'the reviewer\'s own turn ends: nothing was queued for it');
    await b.idle();
    const second = await a.stop('Fixed the shipping discount.', { continued: true });
    assert.equal(second.decision, 'block');
    assert.deepEqual(headers(second.reason).map((x) => [x.id, x.kind]), [[result.deliveryId, 'result']]);
    assert.ok(second.reason.includes(REVIEW));
    assert.match(second.reason, /No reply is expected\. To continue, use agenthub_session_send/, 'a result asks for no reply, so two chats that answer everything come to an end');
    assert.doesNotMatch(second.reason.split('\n')[0], /Reply with agenthub_session_send/);
    assert.deepEqual(await a.stop('Nothing else is waiting.', { continued: true }), {}, 'the result arrived once');

    // A follow-up, and an answer that names no delivery: it answers the oldest open request or follow-up.
    await a.prompt('Ask the reviewer to look again after the fix.');
    const FOLLOW = 'Fixed in the next commit. Please look at the discount again.';
    const follow = await ok(a.tool(T.send, { assignmentId: r.assignmentId, requestId: 'follow-1', kind: 'follow-up', text: FOLLOW }));
    assert.equal(idOf(follow.to), b.sid); assert.equal(follow.state, 'delivered'); assert.equal(follow.transport, 'mailbox');
    const woke2 = await b.woken();
    assert.deepEqual(headers(woke2).map((x) => [x.id, x.kind, x.from]), [[follow.deliveryId, 'follow-up', 'Checkout implementation']]);
    const final = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'result-2', kind: 'result', text: 'The discount is right now.' }));
    assert.deepEqual(await b.stop('Second pass posted.'), {});
    const third = await a.stop('Asked for a second look.');
    assert.deepEqual(headers(third.reason || '').map((x) => [x.id, x.kind]), [[final.deliveryId, 'result']]);
    assert.deepEqual(await a.stop('All done here.', { continued: true }), {});

    // One relationship, five deliveries, each handed over once, in one conversation each.
    const full = await fx.assignment(r.assignmentId);
    assert.equal(full.state, 'open', 'an answer leaves the relationship open for follow-ups');
    assert.deepEqual([full.caller.id, full.target.id, full.role, full.task], [a.sid, b.sid, 'review', TASK]);
    assert.deepEqual(full.deliveries.map((d) => [d.id, d.kind, idOf(d.from), idOf(d.to)]), [
      [r.deliveryId, 'request', a.sid, b.sid], [blocker.deliveryId, 'blocker', b.sid, a.sid], [result.deliveryId, 'result', b.sid, a.sid],
      [follow.deliveryId, 'follow-up', a.sid, b.sid], [final.deliveryId, 'result', b.sid, a.sid]]);
    const by = Object.fromEntries(full.deliveries.map((d) => [d.id, d]));
    assert.deepEqual([by[r.deliveryId].state, by[r.deliveryId].answeredBy], ['answered', result.deliveryId], 'only the explicit result answered the request');
    assert.deepEqual([by[follow.deliveryId].state, by[follow.deliveryId].answeredBy], ['answered', final.deliveryId]);
    assert.equal(by[blocker.deliveryId].state, 'acknowledged');
    for (const d of full.deliveries) { assert.ok(d.deliveredAt, `${d.id} was handed over`); assert.equal(d.withdrawnAt ?? null, null); }
    for (const d of [r, follow]) assert.equal(b.times(d.deliveryId), 1, `${d.deliveryId} reached the reviewer once`);
    for (const d of [blocker, result, final]) assert.equal(a.times(d.deliveryId), 1, `${d.deliveryId} reached the caller once`);
    assert.deepEqual(sorted(await fx.collabArchive(b)), sorted([r.deliveryId, follow.deliveryId]), 'the recipient\'s conversation archives what it was handed');
    assert.deepEqual(sorted(await fx.collabArchive(a)), sorted([blocker.deliveryId, result.deliveryId, final.deliveryId]));

    // Ordinary turn text went nowhere: no Stop was taken for an answer, in either direction.
    const carried = full.deliveries.map((d) => d.text).join('\n');
    for (const chatter of ['Totals refactored', 'Fixed the shipping discount', 'Review posted', 'Second pass posted', 'Asked for a second look']) {
      assert.equal(carried.includes(chatter), false, `"${chatter}" was not relayed`);
      assert.equal(`${a.seen.join('\n')}\n${b.seen.join('\n')}`.includes(chatter), false, `"${chatter}" reached nobody`);
    }
    const st = await fx.state();
    assert.equal(st.sessions.length, 2); assert.deepEqual(st.runs, []); assert.deepEqual((await fx.api('/api/agents')).body.items, []);
    assert.deepEqual(st.collaborations.map((x) => [x.id, x.state]), [[r.assignmentId, 'open']]);
    assert.equal(JSON.stringify(st.collaborations).includes(REVIEW), false, 'state carries no delivery text');
    await fx.assertNoProofStored([r.assignmentId]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ a conversation outlives its process
test('a closed Desktop chat keeps its request under the same id and receives it once when it reopens; nothing is launched for it', async () => {
  const fx = await fixture('reopen');
  try {
    const a = chat(fx, { title: 'Migration lead' }); const b = chat(fx, { title: 'Migration notes' });
    await a.open(); await b.open();
    await b.say('Draft the migration notes.', 'Drafted.');
    await b.close();
    await a.prompt('Ask "Migration notes" to add the rollback section.');
    const [cand] = (await ok(a.tool(T.find, { id: b.sid }))).items;
    assert.equal(cand.status, 'ended'); assert.equal(cand.app.kind, 'desktop'); assert.equal(cand.reach.key, 'reopen');
    assert.equal(cand.reach.command ?? null, null, 'a Desktop conversation is never offered a terminal command');
    assert.doesNotMatch(`${cand.reach.label} ${cand.reach.next}`, TERMINAL_COMMAND);

    const r = await ok(a.tool(T.assign, { target: { id: b.sid }, role: 'implement', task: 'Add the rollback section to the notes.', requestId: 'while-closed' }));
    assert.equal(r.state, 'queued', 'an ended chat was handed nothing'); assert.equal(r.reach.key, 'reopen');
    assert.equal(r.reach.command ?? null, null); assert.match(`${r.reach.label} ${r.next}`, /Claude Desktop/, 'the receipt says where the conversation lives'); assert.doesNotMatch(`${r.reach.label} ${r.next}`, TERMINAL_COMMAND);
    const update = await ok(a.tool(T.send, { assignmentId: r.assignmentId, requestId: 'while-closed-2', kind: 'update', text: 'Use the 14.2 schema for the examples.' }));
    assert.equal(update.state, 'queued');
    assert.deepEqual(await a.stop('Asked; I carry on with the schema.'), {});
    await sleep(500);
    fx.assertNoCli('a closed Desktop chat is not resumed, started or replaced through a CLI');
    let st = await fx.state();
    assert.equal(st.sessions.length, 2, 'no replacement session exists');
    assert.equal(st.sessions.find((s) => s.id === b.sid).status, 'ended');
    assert.deepEqual(st.sessions.find((s) => s.id === b.sid).collab, { open: 1, pending: 2, total: 1 });
    const waits = st.collaborations.find((x) => x.id === r.assignmentId).waiting;
    assert.deepEqual([waits.on, waits.deliveryId, waits.kind, waits.state, waits.reach.key], [b.sid, r.deliveryId, 'request', 'queued', 'reopen'], 'the assignment shows whom it waits on, and with what');
    assert.deepEqual(st.alerts.filter((al) => al.sessionId === b.sid), [], 'a waiting collaboration raises no alert');

    // The same conversation comes back. Opening it begins no turn: its start carries a proof and no message, and the
    // hub says that the chat needs a turn.
    const started = await b.open('resume');
    assert.deepEqual(headers(started), [], 'a reopened conversation is no delivery');
    assert.ok(b.proof, 'its start brings a proof');
    assert.deepEqual([(await fx.public(b)).reach.key, (await fx.assignment(r.assignmentId)).deliveries.map((d) => d.state)], ['turn', ['queued', 'queued']]);
    // The listener that comes with the start takes both, in the order they were sent, and wakes the conversation.
    await b.idle();
    const woke = await b.woken();
    assert.deepEqual(headers(woke).map((h) => h.id), [r.deliveryId, update.deliveryId], 'both arrive with the wake, the request first');
    assert.deepEqual((await fx.assignment(r.assignmentId)).deliveries.map((d) => [d.state, d.transport]), [['delivered', 'mailbox'], ['delivered', 'mailbox']]);
    assert.deepEqual(headers(await b.compact()), [], 'a compaction after the wake brings no second copy');
    assert.deepEqual([b.times(r.deliveryId), b.times(update.deliveryId)], [1, 1], 'each pending message arrived once at the reopened chat');
    assert.ok(b.proof, 'the reopened chat can reply');
    const done = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'rollback-done', kind: 'result', replyTo: r.deliveryId, text: 'Rollback section added.' }));
    assert.deepEqual(await b.stop('Added the rollback section.'), {});
    const quiet = await b.say('Anything else?', 'No.');
    assert.deepEqual(headers(quiet.context + JSON.stringify(quiet.decision)), [], 'nothing arrives a second time');
    assert.deepEqual([b.times(r.deliveryId), b.times(update.deliveryId)], [1, 1]);
    const back = await a.say('Any news from the notes chat?', 'Reading it.');
    assert.equal(a.times(done.deliveryId), 1, 'the answer returned to the initiating chat');
    assert.ok(headers(back.context + (back.decision.reason || '')).some((x) => x.id === done.deliveryId));

    // A later terminal attempt on that id does not turn the Desktop conversation into a CLI one.
    b.observedFrom('terminal');
    await b.say('Continue in a terminal for a moment.', 'Back in the terminal for a moment.');
    const s = await fx.public(b);
    assert.equal(s.app.kind, 'desktop', 'the original Desktop evidence is kept'); assert.equal(s.app.lastSeen?.kind, 'terminal', 'beside the last observed interface');
    assert.equal(s.hostSessionId, b.hostSessionId);
    await b.close();
    const closed = (await ok(a.tool(T.find, { id: b.sid }))).items[0];
    assert.equal(closed.reach.key, 'reopen'); assert.equal(closed.reach.command ?? null, null);
    st = await fx.state();
    assert.equal(st.sessions.length, 2); assert.deepEqual(st.runs, []);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ context loss
test('after compaction a caller with nothing but a fresh proof finds its assignment and its unread reply, and a reworded retry sends no second request', async () => {
  const fx = await fixture('context-loss');
  try {
    const a = chat(fx, { title: 'Importer work' }); const b = chat(fx, { title: 'Importer helper' });
    await a.open(); await b.open(); await b.idle();
    await a.prompt('Have "Importer helper" write the CSV fixtures.');
    const r = await ok(a.tool(T.assign, { target: { name: 'Importer helper' }, role: 'implement', task: 'Write CSV fixtures for the importer tests.', requestId: 'fixtures-1' }));
    await b.woken();
    const question = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'q-1', kind: 'question', replyTo: r.deliveryId, text: 'Comma or semicolon as the separator?' }));
    assert.equal(question.state, 'queued');

    // The caller's context is compacted in the middle of its turn: no assignment id, no proof, no delivery text.
    const ctx = await a.compact();
    assert.ok(a.proof, 'compaction hands the session a proof: it needs nothing it remembered');
    assert.ok(a.times(question.deliveryId) <= 1 && headers(ctx).length <= 1, 'compaction hands over at most what was waiting');
    const inbox = await ok(a.tool(T.receive));
    const item = inbox.items.find((x) => x.id === question.deliveryId);
    assert.ok(item, 'a reconnecting participant reads its pending messages without any transcript');
    assert.deepEqual([item.assignmentId, item.kind, idOf(item.from), idOf(item.replyTo)], [r.assignmentId, 'question', b.sid, r.deliveryId]);
    assert.deepEqual(headers(item.text).map((x) => x.id), [question.deliveryId], 'the text is the rendered delivery');
    assert.ok(item.text.includes('Comma or semicolon'));
    assert.equal((await ok(a.tool(T.receive, { assignmentId: r.assignmentId }))).items.some((x) => x.id === question.deliveryId), true, 'reading does not acknowledge');
    const mine = await ok(a.tool(T.status, { assignmentId: r.assignmentId }));
    const known = (mine.items || [mine]).find((x) => x.id === r.assignmentId);
    assert.deepEqual([known.state, known.role, known.task, known.target.id, known.caller.id], ['open', 'implement', 'Write CSV fixtures for the importer tests.', b.sid, a.sid]);

    // It asks again, as a model that lost the receipt would: new request id, other words. Still one request.
    const retry = await ok(a.tool(T.assign, { target: { name: 'Importer helper' }, role: 'implement', task: 'Create the CSV test fixtures.', requestId: 'fixtures-after-compaction' }));
    assert.deepEqual([retry.assignmentId, retry.existing], [r.assignmentId, true]);
    assert.deepEqual(await fx.collabArchive(b), [r.deliveryId], 'the helper holds one request');

    // Answering the question settles it: it is not handed over again at the turn's end.
    const answer = await ok(a.tool(T.send, { assignmentId: r.assignmentId, requestId: 'a-1', kind: 'update', replyTo: question.deliveryId, text: 'Semicolon.' }));
    assert.equal(idOf(answer.to), b.sid);
    assert.equal((await ok(a.tool(T.receive))).items.some((x) => x.id === question.deliveryId), false);
    assert.deepEqual(await a.stop('Answered the separator question.'), {}, 'a message read and answered through the tools is not injected again');
    assert.ok(['acknowledged', 'answered'].includes((await fx.assignment(r.assignmentId)).deliveries.find((d) => d.id === question.deliveryId).state));
    assert.equal(b.times(r.deliveryId), 1);

    // An enrolled coordinator that lost its handle the same way: a fresh proof still arrives and acts for the same session.
    const c = chat(fx, { title: 'Release coordinator' });
    await c.open();
    const ticket = (await c.prompt('Coordinate the release work.')).match(TICKET_RE)?.[0];
    assert.ok(ticket, 'a plain chat is still offered coordinator enrollment');
    const enrolled = await ok(fx.call(T.enroll, { ticket, requestId: 'enroll-c' }));
    assert.equal(enrolled.sessionId, c.sid);
    assert.equal((await ok(fx.call(T.find, { handle: enrolled.handle, name: 'importer helper' }))).items[0].id, b.sid, 'a handle identifies the caller too');
    await c.compact();
    assert.ok(c.proof, 'a session with a registered handle still gets a proof after compaction');
    const back = await ok(fx.call(T.enroll, { proof: c.proof, requestId: 'enroll-c-again' }));
    assert.deepEqual([back.sessionId, back.agent.id, back.reconnected], [c.sid, enrolled.agent.id, true], 'the proof reconnects it to the coordinator it already is');
    assert.equal((await ok(fx.call(T.find, { handle: back.handle, name: 'importer helper' }))).items[0].id, b.sid, 'the handle it got back works');
    const viaProof = await ok(c.tool(T.assign, { target: { id: b.sid }, role: 'review', task: 'Check the fixtures.', requestId: 'c-assign' }));
    assert.notEqual(viaProof.assignmentId, r.assignmentId, 'each caller has its own relationship with the target');
    assert.equal((await fx.assignment(viaProof.assignmentId)).caller.id, c.sid);
    const agents = (await fx.api('/api/agents')).body.items;
    assert.deepEqual(agents.map((x) => [x.id, x.role]), [[enrolled.agent.id, 'coordinator']], 'the proof created no second coordinator');
    assert.equal((await fx.state()).sessions.length, 3);
    await fx.assertNoProofStored([r.assignmentId, viaProof.assignmentId]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ several reviewers, and release
test('three reviewers proceed independently while a fourth is offline; releasing one withdraws its unsent work and leaves every chat and the other assignments as they were', async () => {
  const fx = await fixture('release');
  try {
    const a = chat(fx, { title: 'Parser rewrite' });
    const o1 = chat(fx, { title: 'Opus one', model: 'claude-opus-5-6' }); const o2 = chat(fx, { title: 'Opus two', model: 'claude-opus-5-6' }); const o3 = chat(fx, { title: 'Opus three', model: 'claude-opus-5-6' });
    const f = chat(fx, { title: 'Fable offline' });
    for (const c of [a, o1, o2, o3, f]) await c.open();
    for (const c of [o1, o2, o3]) await c.idle();
    await f.close();
    await a.prompt('Have the three Opus chats and "Fable offline" review the parser rewrite, independently.');
    const R = {};
    for (const [key, c] of [['o1', o1], ['o2', o2], ['o3', o3], ['f', f]]) R[key] = await ok(a.tool(T.assign, { target: { name: c.title }, role: 'review', task: `Review the parser rewrite (${c.title}).`, requestId: `assign-${key}` }));
    assert.equal(new Set(Object.values(R).map((x) => x.assignmentId)).size, 4, 'one assignment per reviewer');
    assert.deepEqual([R.o1.state, R.o2.state, R.o3.state, R.f.state], ['delivered', 'delivered', 'delivered', 'queued']);
    assert.equal(R.f.reach.key, 'reopen');
    for (const [key, c] of [['o1', o1], ['o2', o2], ['o3', o3]]) assert.deepEqual(headers(await c.woken()).map((x) => [x.id, x.assignmentId]), [[R[key].deliveryId, R[key].assignmentId]], `${c.title} was handed its own request only`);

    // Answers in any order, addressed by assignment.
    const res3 = await ok(o3.tool(T.send, { assignmentId: R.o3.assignmentId, requestId: 'r3', kind: 'result', replyTo: R.o3.deliveryId, text: 'Opus three: no findings.' }));
    assert.deepEqual(await o3.stop('Posted.'), {});
    const q1 = await ok(o1.tool(T.send, { assignmentId: R.o1.assignmentId, requestId: 'q1', kind: 'question', text: 'Opus one: which grammar version?' }));
    const got = await a.stop('Waiting for the reviews.');
    assert.deepEqual(sorted(headers(got.reason || '').map((x) => x.id)), sorted([res3.deliveryId, q1.deliveryId]), 'two reviewers reached the caller independently');
    await refused(o2.tool(T.send, { assignmentId: R.o3.assignmentId, requestId: 'intruder', kind: 'update', text: 'Not my assignment.' }), 'not_party');
    await refused(o2.tool(T.release, { assignmentId: R.o3.assignmentId, requestId: 'intruder-release' }), 'not_party');
    const peek = await o2.tool(T.status, { assignmentId: R.o3.assignmentId });
    assert.ok(peek.error ? peek.body.code === 'not_party' : (peek.body.items || []).length === 0, 'a non-party reads nothing of another assignment');

    // A follow-up waits behind Opus one's turn; the caller then releases that assignment.
    const pendingFollow = await ok(a.tool(T.send, { assignmentId: R.o1.assignmentId, requestId: 'f1', kind: 'follow-up', replyTo: q1.deliveryId, text: 'Grammar 3. Also check the lexer.' }));
    assert.equal(pendingFollow.state, 'queued');
    const untouched = async () => { const st = await fx.state(); return JSON.stringify(st.sessions.map((s) => [s.id, s.status, !!s.muted, s.run, s.agentId ?? null, s.endedAt ?? null]).sort()); };
    const sessionsBefore = await untouched();
    const rel = await ok(a.tool(T.release, { assignmentId: R.o1.assignmentId, requestId: 'release-o1', reason: 'Two reviews are enough.' }));
    assert.deepEqual([rel.assignmentId, rel.state, rel.withdrawn], [R.o1.assignmentId, 'released', 1], 'the one message not yet handed over was withdrawn');
    assert.deepEqual([(await ok(a.tool(T.release, { assignmentId: R.o1.assignmentId, requestId: 'release-o1', reason: 'Two reviews are enough.' }))).replayed, rel.replayed], [true, false]);
    assert.equal(await untouched(), sessionsBefore, 'release changed no session');
    await refused(a.tool(T.send, { assignmentId: R.o1.assignmentId, requestId: 'after-release', kind: 'follow-up', text: 'One more thing.' }), 'released');
    // Opus one was handed the request before the release and answers it late: kept in the history, handed to nobody.
    const late = await o1.tool(T.send, { assignmentId: R.o1.assignmentId, requestId: 'late', kind: 'result', replyTo: R.o1.deliveryId, text: 'Opus one: late findings.' });
    assert.equal(late.error, false, `an answer to what it was handed before the release is kept, not refused: ${JSON.stringify(late.body)}`);
    assert.deepEqual([late.body.state, late.body.late], ['withdrawn', true], 'the receipt says that it is kept and handed to nobody');
    assert.match(String(late.body.next), /nobody receives/i);
    assert.deepEqual(await o1.stop('Stopping here.'), {}, 'the withdrawn follow-up is not handed over');
    const o1Later = await o1.say('Anything from the parser chat?', 'Nothing.');
    assert.equal(o1.times(pendingFollow.deliveryId), 0); assert.deepEqual(headers(o1Later.context), []);
    const released = await fx.assignment(R.o1.assignmentId);
    assert.equal(released.state, 'released'); assert.equal(idOf(released.releasedBy), a.sid);
    assert.equal(released.deliveries.find((d) => d.id === pendingFollow.deliveryId).state, 'withdrawn');
    assert.notEqual(released.deliveries.find((d) => d.id === R.o1.deliveryId).state, 'withdrawn', 'what was handed over cannot be recalled');
    const lateRows = released.deliveries.filter((d) => /late findings/.test(d.text));
    assert.equal(lateRows.length, 1, 'the late reply is in the released assignment\'s history');
    assert.ok(lateRows[0].acceptedAt >= released.releasedAt && !lateRows[0].deliveredAt, 'after the release, and never handed over');
    assert.equal(released.deliveries.some((d) => /One more thing/.test(d.text)), false, 'a new send after the release left nothing behind');
    const afterRelease = await a.say('Did anything arrive after the release?', 'Checking.');
    assert.equal(/late findings/.test(a.seen.join('\n')), false, 'a late reply to a released assignment is delivered to nobody');
    assert.deepEqual(headers(afterRelease.context + (afterRelease.decision.reason || '')).filter((x) => x.assignmentId === R.o1.assignmentId), []);

    // The rest is intact: the others answer, the offline one resumes later, and the released chat can be asked again.
    let st = await fx.state();
    const stateOf = (id) => st.collaborations.find((x) => x.id === id)?.state;
    assert.deepEqual([stateOf(R.o1.assignmentId), stateOf(R.o2.assignmentId), stateOf(R.o3.assignmentId), stateOf(R.f.assignmentId)], ['released', 'open', 'open', 'open']);
    const res2 = await ok(o2.tool(T.send, { assignmentId: R.o2.assignmentId, requestId: 'r2', kind: 'result', replyTo: R.o2.deliveryId, text: 'Opus two: one finding in the lexer.' }));
    await f.open('resume'); await f.idle();
    await f.nextArrival('What did I miss?');
    assert.equal(f.times(R.f.deliveryId), 1, 'the offline reviewer received its request once it resumed');
    const resF = await ok(f.tool(T.send, { assignmentId: R.f.assignmentId, requestId: 'rf', kind: 'result', replyTo: R.f.deliveryId, text: 'Fable: approve.' }));
    await a.say('Collect the remaining reviews.', 'Collected.');
    assert.deepEqual([a.times(res2.deliveryId), a.times(resF.deliveryId), a.times(res3.deliveryId), a.times(q1.deliveryId)], [1, 1, 1, 1]);
    const anew = await ok(a.tool(T.assign, { target: { name: 'Opus one' }, role: 'review', task: 'Review the lexer only.', requestId: 'assign-o1-again' }));
    assert.notEqual(anew.assignmentId, R.o1.assignmentId); assert.notEqual(anew.existing, true, 'a released assignment is not reused');
    assert.equal(anew.replyChannel.state, 'ready', 'a target that already replied through the tools has a proven reply channel');
    assert.deepEqual((await fx.assignment(anew.assignmentId)).deliveries.map((d) => d.kind), ['request'], 'the late reply is not carried into the new assignment');

    // The owner can release too (the Sessions view), a participant's later send is then refused the same way.
    const byOwner = await fx.api(`/api/collab/assignments/${R.o2.assignmentId}/release`, { requestId: 'owner-release' });
    assert.equal(byOwner.status, 200); assert.equal(byOwner.body.state, 'released');
    await refused(o2.tool(T.send, { assignmentId: R.o2.assignmentId, requestId: 'r2-more', kind: 'update', text: 'More.' }), 'released');
    st = await fx.state();
    assert.equal(st.sessions.length, 5); assert.deepEqual(st.runs, []); assert.deepEqual((await fx.api('/api/agents')).body.items, []);
    for (const c of [a, o1, o2, o3, f]) assert.notEqual(st.sessions.find((s) => s.id === c.sid).status, 'ended', `${c.title} is still there`);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ no crossover with flows
test('a chat bound to a running flow keeps its flow: a new assignment is refused before anything is stored, an existing one waits, and neither kind of reply stands in for the other', async () => {
  const fx = await fixture('flow');
  try {
    const c = chat(fx, { title: 'Outside caller' }); const p1 = chat(fx, { title: 'Flow driver' }); const p2 = chat(fx, { title: 'Flow navigator' });
    for (const x of [c, p1, p2]) await x.open();
    await p2.idle();
    await c.prompt('Ask "Flow navigator" for a second opinion on the tokenizer.');
    const r = await ok(c.tool(T.assign, { target: { name: 'Flow navigator' }, role: 'review', task: 'Second opinion on the tokenizer.', requestId: 'before-run' }));
    await p2.woken();
    assert.deepEqual(await p2.stop('Noted, looking into it.'), {});

    const run = (await fx.api('/api/runs', { flowId: 'ping-pong', bindings: { a: p1.sid, b: p2.sid }, params: { task: 'Alternate on the parser.' } })).body;
    assert.ok(run.id, JSON.stringify(run));
    const runNow = async () => (await fx.api(`/api/runs/${run.id}`)).body;

    // A new assignment would take one of the flow's turns: refused, with the run, before anything is written.
    const before = await fx.footprint();
    const conflict = await refused(c.tool(T.assign, { target: { name: 'Flow driver' }, role: 'review', task: 'Review this instead.', requestId: 'into-run' }), 'flow_conflict');
    assert.match(`${conflict.error} ${conflict.reason || ''}`, /flow|run/i, 'the refusal names the reason'); assert.equal(conflict.runId, run.id, 'and the run');
    assert.equal(await fx.footprint(), before, 'a refused assignment stored and queued nothing');
    assert.equal((await ok(c.tool(T.find, { id: p1.sid }))).items[0].reach.key, 'flow');

    // The assignment made earlier stays, but a message for the bound chat is held: it is not mixed into the flow's turn.
    const HELD = 'Follow-up held while the navigator is in a run.';
    const held = await ok(c.tool(T.send, { assignmentId: r.assignmentId, requestId: 'while-bound', kind: 'follow-up', text: HELD }));
    assert.deepEqual([held.state, held.transport, held.reach.key], ['queued', 'held-flow', 'flow']);
    assert.deepEqual(await c.stop('Asked; the navigator is in a run.'), {});

    const kickoff = await p1.prompt('go');
    assert.match(kickoff, /\[agent-hub\][\s\S]*Alternate on the parser\./, 'the driver receives the flow\'s kickoff');
    assert.deepEqual(headers(kickoff), []);
    await p1.stop('Driver: parser step one is done.');
    assert.ok(await eventually(async () => (await fx.session(p2)).outbox.some((it) => JSON.stringify(it.text).includes('parser step one'))), 'the flow routed the driver\'s reply to the navigator');
    assert.equal((await runNow()).step, 'b-turn');
    const turn = await p2.prompt('next');
    assert.match(turn, /Driver: parser step one is done\./, 'the navigator receives the flow\'s instruction');
    assert.equal(turn.includes(HELD), false, 'the held collaboration message is not handed over inside the flow\'s turn'); assert.deepEqual(headers(turn), []);

    // The navigator answers the outside caller explicitly, mid-run: that goes to the caller and moves no step.
    const mid = await runNow();
    const SIDE = 'Second opinion: the tokenizer is fine.';
    const side = await ok(p2.tool(T.send, { assignmentId: r.assignmentId, requestId: 'side-result', kind: 'result', replyTo: r.deliveryId, text: SIDE }));
    assert.equal(idOf(side.to), c.sid);
    const still = await runNow();
    assert.deepEqual([still.step, still.status, still.history.length], [mid.step, mid.status, mid.history.length], 'a collaboration reply completes no step');
    await p2.stop('DONE the parser is complete.');
    assert.ok(await eventually(async () => (await runNow()).status === 'done'), 'the navigator\'s turn-final message ended the run, once');

    // The outside caller gets the explicit result and nothing of the flow.
    const news = await c.say('Any answer from the navigator?', 'Reading.');
    assert.deepEqual(headers(news.context + (news.decision.reason || '')).map((x) => [x.id, x.kind]), [[side.deliveryId, 'result']]);
    assert.equal(/parser step one|parser is complete|\[agent-hub\]/.test(c.seen.join('\n')), false, 'no flow instruction or step reply reached the outside caller');
    const full = await fx.assignment(r.assignmentId);
    assert.deepEqual(full.deliveries.map((d) => d.kind), ['request', 'follow-up', 'result'], 'the flow\'s replies never became collaboration deliveries');
    assert.equal(/parser step one|parser is complete/.test(JSON.stringify(full)), false);

    // The run let the navigator go: the held follow-up now arrives, once. The driver never saw the side conversation.
    await p2.idle();
    await p2.nextArrival('Anything held back for me?');
    assert.equal(p2.times(held.deliveryId), 1, 'the held message is delivered once the run released the chat');
    await p2.stop('Read the follow-up.');
    const again = await p2.say('And now?', 'Nothing more.');
    assert.equal(p2.times(held.deliveryId), 1); assert.deepEqual(headers(again.context), []);
    assert.deepEqual(headers(p1.seen.join('\n')), [], 'the flow partner received no collaboration message');
    assert.equal(p1.seen.join('\n').includes(SIDE), false);
    assert.equal((await fx.state()).runs.length, 1, 'collaboration started no run');
    fx.assertNoCli();
  } finally { await fx.close(); }
});

test('a muted chat stays muted: the request waits with the reason and arrives once after the owner unmutes it', async () => {
  const fx = await fixture('muted');
  try {
    const a = chat(fx, { title: 'Docs lead' }); const b = chat(fx, { title: 'Docs editor' });
    await a.open(); await b.open(); await b.idle();
    assert.equal((await fx.api(`/api/sessions/${encodeURIComponent(b.sid)}/mute`, { muted: true })).status, 200);
    await a.prompt('Ask "Docs editor" to proofread the guide.');
    const r = await ok(a.tool(T.assign, { target: { name: 'Docs editor' }, role: 'review', task: 'Proofread the guide.', requestId: 'muted-1' }));
    assert.deepEqual([r.state, r.transport, r.reach.key], ['queued', 'muted', 'muted'], 'the receipt says why it waits');
    assert.match(String(r.next), /mute/i);
    assert.equal(await b.woken(700), null, 'a muted chat is not woken');
    const quiet = await b.say('Carry on with the glossary.', 'Glossary updated.');
    assert.deepEqual(headers(quiet.context + JSON.stringify(quiet.decision)), [], 'nothing is injected while muted');
    assert.equal((await fx.public(b)).muted, true, 'the assignment did not unmute it');
    assert.equal((await fx.assignment(r.assignmentId)).deliveries[0].state, 'queued');

    await b.idle();
    assert.equal((await fx.api(`/api/sessions/${encodeURIComponent(b.sid)}/mute`, { muted: false })).status, 200);
    await b.nextArrival('Anything waiting?', 3000);
    assert.equal(b.times(r.deliveryId), 1, 'the request arrives once the owner unmutes');
    await b.stop('Proofreading now.');
    const later = await b.say('Anything else?', 'No.');
    assert.equal(b.times(r.deliveryId), 1); assert.deepEqual(headers(later.context), []);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ identity
test('a proof acts only for its own chat and its current session generation, and a party sees only its own assignments', async () => {
  const fx = await fixture('identity');
  try {
    const a = chat(fx, { title: 'Auth work' }); const b = chat(fx, { title: 'Auth review' }); const x = chat(fx, { title: 'Bystander' });
    for (const c of [a, b, x]) await c.open();
    await b.idle();
    await a.prompt('Ask "Auth review" to check the token rotation.'); await x.prompt('Unrelated work.');
    assert.notEqual(a.proof, x.proof, 'each chat gets its own proof');

    await refused(fx.call(T.find, { name: 'auth' }), 'identity_required', 'invalid_arguments');
    await refused(fx.call(T.find, { proof: 'agenthub-proof:AAAA.BBBB', name: 'auth' }), 'proof_invalid');
    const at = a.proof.length - 8; // inside the signature, where every character counts
    const tampered = a.proof.slice(0, at) + (a.proof[at] === 'A' ? 'B' : 'A') + a.proof.slice(at + 1);
    await refused(fx.call(T.find, { proof: tampered, name: 'auth' }), 'proof_invalid');
    assert.deepEqual((await fx.asClient('/api/collab/find', { method: 'POST', body: { name: 'auth' } })).status, 401, 'the bridge credential alone names no caller');

    const r = await ok(a.tool(T.assign, { target: { name: 'Auth review' }, role: 'review', task: 'Check the token rotation.', requestId: 'auth-1' }));
    const woke = await b.woken();
    assert.equal(proofsIn(woke).includes(a.proof), false, 'a delivered request never carries the sender\'s proof');
    const reply = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'auth-q', kind: 'question', replyTo: r.deliveryId, text: 'Which rotation window?' }));
    assert.equal(idOf((await fx.assignment(r.assignmentId)).deliveries.find((d) => d.id === reply.deliveryId).from), b.sid, 'the reply capability acts for the recipient, not the sender');

    // A third chat: it can look sessions up, but the assignment and its messages are not its own.
    assert.equal((await ok(x.tool(T.find, { name: 'auth review' }))).total, 1);
    await refused(x.tool(T.send, { assignmentId: r.assignmentId, requestId: 'x-1', kind: 'update', text: 'Let me in.' }), 'not_party');
    await refused(x.tool(T.acknowledge, { deliveryId: reply.deliveryId }), 'not_party');
    assert.deepEqual((await ok(x.tool(T.receive))).items, [], 'a bystander\'s inbox holds none of it');
    for (const tool of [T.receive, T.status]) {
      const peek = await x.tool(tool, { assignmentId: r.assignmentId });
      assert.ok(peek.error ? peek.body.code === 'not_party' : (peek.body.items || []).length === 0, `${tool} shows a bystander nothing of the assignment`);
    }
    assert.equal((await ok(a.tool(T.receive))).items.some((i) => i.id === reply.deliveryId), true, 'the caller reads its own');
    await refused(a.tool(T.acknowledge, { deliveryId: reply.deliveryId, text: 'not the delivered text' }), 'delivery_mismatch');
    assert.equal((await a.tool(T.send, { assignmentId: r.assignmentId, requestId: 'bad-reply-to', kind: 'update', replyTo: r.deliveryId, text: 'Replying to my own request.' })).error, true, 'replyTo must name a delivery addressed to the sender');
    await refused(a.tool(T.send, { assignmentId: r.assignmentId, requestId: 'bad-kind', kind: 'request', text: 'A second request under one assignment.' }), 'kind', 'invalid_arguments');
    await refused(a.tool(T.send, { assignmentId: 'sa0000000000', requestId: 'no-such', kind: 'update', text: 'To nobody.' }), 'unknown_assignment');
    await refused(a.tool(T.acknowledge, { deliveryId: 'sd0000000000' }), 'unknown_delivery');

    // The proof dies with the session generation: after the chat closes, and after it comes back with a new one.
    const old = a.proof;
    await a.stop('Asked the reviewer.');
    await a.close();
    await refused(fx.call(T.find, { proof: old, name: 'auth' }), 'session_ended', 'proof_stale');
    await refused(fx.call(T.send, { proof: old, assignmentId: r.assignmentId, requestId: 'ghost', kind: 'update', text: 'From a closed chat.' }), 'session_ended', 'proof_stale');
    await a.open('resume');
    await a.prompt('Back again.');
    assert.ok(a.proof && a.proof !== old, 'the reopened chat gets a fresh proof');
    await refused(fx.call(T.find, { proof: old, name: 'auth' }), 'proof_stale');
    const mine = await ok(a.tool(T.status, { assignmentId: r.assignmentId }));
    assert.equal((mine.items || [mine])[0].id, r.assignmentId, 'the same chat still owns its assignment after reopening');
    assert.equal((await fx.assignment(r.assignmentId)).deliveries.some((d) => /closed chat|Let me in|own request|second request/.test(d.text)), false, 'no refused call left a message behind');
    await fx.assertNoProofStored([r.assignmentId]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ across runtimes
test('a Codex caller gets its answer in the originating thread: submitted to its queue once, delivered when that turn starts, and no other CLI call is made', async () => {
  const fx = await fixture('codex-caller', { codexQueue: true });
  try {
    const x = chat(fx, { agent: 'codex', title: 'Ledger work', app: 'chatgpt', toolHooks: true }); const y = chat(fx, { title: 'Ledger review', toolHooks: true });
    await x.open(); await y.open(); await y.idle();
    await x.prompt('Use the Claude session "Ledger review" to review this branch. Keep implementing while it reviews.');
    assert.ok(x.proof, 'a Codex prompt carries a proof too');
    const r = await ok(x.tool(T.assign, { target: { name: 'Ledger review' }, role: 'review', task: 'Review the ledger rounding.', requestId: 'ledger-1' }));
    assert.deepEqual([r.target.id, r.state, r.transport], [y.sid, 'delivered', 'mailbox']);
    assert.deepEqual(headers(await y.woken()).map((h) => [h.id, h.from, h.provider]), [[r.deliveryId, 'Ledger work', 'codex']]);
    assert.deepEqual(await x.stop('Implementing the rounding meanwhile.'), {});
    fx.assertNoCli('delivering to a Claude Desktop chat used no CLI');

    const result = await ok(y.tool(T.send, { assignmentId: r.assignmentId, requestId: 'ledger-result', kind: 'result', replyTo: r.deliveryId, text: 'Rounding is correct; one naming note.' }));
    assert.deepEqual([result.state, result.transport, result.reach.key], ['submitted', 'codex-queue', 'queue'], 'an idle Codex thread takes the answer through its queue: a receipt, not yet a delivery');
    assert.deepEqual(await y.stop('Review sent.'), {});
    const queued = fx.cliReach();
    assert.equal(queued.length, 1, `one CLI call in all: ${JSON.stringify(queued).slice(0, 300)}`);
    assert.deepEqual([queued[0].bin, queued[0].argv[0], queued[0].argv[1]], ['codex', 'queue', `--thread=${x.id}`], 'submitted once, to the originating thread');
    const text = queued[0].argv[2].replace(/^--message=/, '');
    assert.deepEqual(headers(text).map((h) => [h.id, h.kind]), [[result.deliveryId, 'result']]);
    assert.equal((await fx.assignment(r.assignmentId)).deliveries.find((d) => d.id === result.deliveryId).state, 'submitted');

    // The thread starts a turn with exactly that text: now it is delivered.
    await x.prompt(text);
    x.see(text);
    const delivered = (await fx.assignment(r.assignmentId)).deliveries.find((d) => d.id === result.deliveryId);
    assert.ok(['delivered', 'acknowledged', 'answered'].includes(delivered.state), `the queued answer is delivered once its turn starts (${delivered.state})`);
    assert.ok(delivered.submittedAt && delivered.deliveredAt && delivered.deliveredAt >= delivered.submittedAt);
    assert.equal((await fx.assignment(r.assignmentId)).deliveries.find((d) => d.id === r.deliveryId).state, 'answered');
    assert.deepEqual(await x.stop('Read the review.'), {});
    const quiet = await x.say('Anything else from the reviewer?', 'No.');
    assert.deepEqual(headers(quiet.context + JSON.stringify(quiet.decision)), [], 'the answer is not handed over a second time');
    assert.equal(fx.cliReach().length, 1, 'no further CLI call');
    assert.equal(fx.cliCalls().some((c) => c.bin === 'claude' && !HARMLESS(c)), false);
    assert.equal((await fx.state()).sessions.length, 2);
    await fx.assertNoProofStored([r.assignmentId]);
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ on its way during a restart or a release
test('a message read with the tool is not handed over again by a hook, and one waiting for a busy chat survives hub restarts as a single copy', async () => {
  const fx = await fixture('read-once');
  try {
    const a = chat(fx, { title: 'Parser work' }); const b = chat(fx, { title: 'Parser review' });
    await a.open(); await b.open();
    await b.prompt('Refactor the tokenizer.'); // busy, and nothing polls for it: only its own turn end or its own call brings a message
    await a.prompt('Ask "Parser review" to check the grammar.');
    const r = await ok(a.tool(T.assign, { target: { name: 'Parser review' }, role: 'review', task: 'Check the grammar file.', requestId: 'p-1' }));
    assert.deepEqual([r.state, r.transport, r.reach.key], ['queued', 'outbox-at-stop', 'busy']);
    await fx.restart();
    await sleep(1200); // the hub settles what it finds at startup
    assert.deepEqual((await fx.public(b)).collab, { open: 1, pending: 1, total: 1 });

    const inbox = await ok(b.tool(T.receive));
    assert.deepEqual(inbox.items.map((i) => i.id), [r.deliveryId], 'the busy chat reads its request in the middle of its turn');
    const follow = await ok(a.tool(T.send, { assignmentId: r.assignmentId, requestId: 'p-2', kind: 'follow-up', text: 'Also the lexer tests.' }));
    assert.deepEqual([follow.state, follow.transport], ['queued', 'outbox-at-stop']);
    await fx.restart();
    await sleep(1200);
    assert.equal((await fx.assignment(r.assignmentId)).replyChannel.state, 'ready', 'a chat that called the tools is still known to have them after a hub restart');

    const stop = await b.stop('Tokenizer refactored.');
    assert.equal(stop.decision, 'block', JSON.stringify(stop));
    assert.deepEqual(headers(stop.reason).map((h) => h.id), [follow.deliveryId], 'only the unread message is handed over: the one read with the tool is not repeated');
    assert.deepEqual(await b.stop('Nothing else.', { continued: true }), {});
    const next = await b.say('Anything waiting?', 'No.');
    assert.deepEqual(headers(next.context + JSON.stringify(next.decision)), [], 'and nothing arrives a second time later');
    assert.deepEqual((await fx.collabArchive(b)).sort(), [r.deliveryId, follow.deliveryId].sort(), 'the conversation shows each message once');
    const full = await fx.assignment(r.assignmentId);
    assert.deepEqual(full.deliveries.map((d) => [d.kind, d.state]), [['request', 'delivered'], ['follow-up', 'delivered']]);
    assert.equal(full.deliveries[0].transport, 'receive');
    assert.deepEqual((await fx.public(b)).collab, { open: 1, pending: 0, total: 1 });
    await fx.assertNoProofStored([r.assignmentId]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

test('a request that sits in a Codex queue when its assignment is released cannot be recalled: the release says so, a hub restart submits nothing again, and the answer reaches nobody', async () => {
  const fx = await fixture('release-in-queue', { codexQueue: true });
  try {
    const a = chat(fx, { title: 'Ledger work' }); const x = chat(fx, { agent: 'codex', title: 'Ledger codex', app: 'chatgpt' });
    await a.open(); await x.open();
    await x.say('Tidy the ledger module.', 'Done.'); // an idle Codex thread
    await a.prompt('Ask the Codex thread "Ledger codex" for a review.');
    const r = await ok(a.tool(T.assign, { target: { name: 'Ledger codex' }, role: 'review', task: 'Review the ledger rounding.', requestId: 'queue-1' }));
    assert.deepEqual([r.state, r.transport], ['submitted', 'codex-queue']);
    const rel = await ok(a.tool(T.release, { assignmentId: r.assignmentId, requestId: 'queue-release', reason: 'Not needed any more.' }));
    assert.deepEqual([rel.state, rel.withdrawn, rel.inCodexQueue], ['released', 0, 1], 'Codex holds the request: the release reports that it could not be taken back');
    assert.deepEqual(await a.stop('Released it.'), {});
    await fx.restart();
    await sleep(1200);
    assert.equal(fx.cliReach().length, 1, 'a hub restart submits nothing a second time');
    assert.deepEqual((await fx.public(x)).collab, { open: 0, pending: 0, total: 1 }, 'nothing is counted as waiting for it under a released assignment');

    // The thread starts the queued turn after all: the request was handed over, once.
    const text = fx.cliReach()[0].argv[2].replace(/^--message=/, '');
    const ctx = await x.prompt(text); x.see(text);
    assert.deepEqual(headers(ctx), [], 'the hook adds no second copy to the queued turn');
    assert.equal((await fx.assignment(r.assignmentId)).deliveries.find((d) => d.id === r.deliveryId).state, 'delivered');
    const late = await x.tool(T.send, { assignmentId: r.assignmentId, requestId: 'queue-late', kind: 'result', replyTo: r.deliveryId, text: 'Codex: the rounding is fine.' });
    const told = late.body;
    assert.equal(late.error, false, `the answer to a request it was handed is kept, not refused: ${JSON.stringify(told)}`);
    assert.deepEqual([told.state, told.late], ['withdrawn', true], 'and its sender is told that nobody receives it');
    assert.deepEqual(await x.stop('Reviewed.'), {});
    const quiet = await a.say('Anything from Codex?', 'No.');
    assert.deepEqual(headers(quiet.context + JSON.stringify(quiet.decision)), [], 'the releasing chat gets nothing under the released assignment');
    assert.equal(fx.cliReach().length, 1, 'and no further CLI call was made');
    const full = await fx.assignment(r.assignmentId);
    // The late answer shows that the request was read. It does not answer it: nobody received it.
    assert.deepEqual(full.deliveries.map((d) => [d.kind, d.state, !!d.late]), [['request', 'acknowledged', false], ['result', 'withdrawn', true]]);
    assert.equal(full.deliveries[1].id, told.deliveryId, 'the sender was given the id its answer is kept under');
    await fx.assertNoProofStored([r.assignmentId]);
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ a message known by its id before it arrives
test('a reply or an acknowledgement that names a message still waiting in the hub is refused, and the message arrives whole', async () => {
  const fx = await fixture('reply-to-unread');
  try {
    const a = chat(fx, { title: 'Parser work' }); const b = chat(fx, { title: 'Parser review' });
    await a.open(); await b.open();
    await b.prompt('Refactor the tokenizer.'); // busy: the request waits in the hub for its turn end
    await a.prompt('Ask "Parser review" to check the grammar.');
    const END = 'THE LAST LINE OF THE TASK.';
    const r = await ok(a.tool(T.assign, { target: { name: 'Parser review' }, role: 'review', task: `Check the grammar file. ${'A detail that matters. '.repeat(30)}${END}`, requestId: 'unread-1' }));
    assert.deepEqual([r.state, r.transport], ['queued', 'outbox-at-stop']);

    // The busy chat lists its assignments: the beginning of the task, and the id of the message that waits for it.
    const listed = (await ok(b.tool(T.status))).items[0];
    assert.equal(listed.waiting.deliveryId, r.deliveryId); assert.equal(listed.task.includes(END), false, 'the list shows only the beginning of the task');
    const early = { assignmentId: r.assignmentId, requestId: 'unread-reply', kind: 'update', replyTo: r.deliveryId, text: 'On it.' };
    await refused(b.tool(T.send, early), 'not_delivered');
    await refused(b.tool(T.acknowledge, { deliveryId: r.deliveryId }), 'not_delivered');
    assert.deepEqual((await fx.assignment(r.assignmentId)).deliveries.map((d) => [d.kind, d.state]), [['request', 'queued']], 'the request still waits, and the refused reply left nothing behind');

    const stop = await b.stop('Tokenizer refactored.');
    assert.equal(stop.decision, 'block', JSON.stringify(stop));
    assert.deepEqual(headers(stop.reason).map((h) => h.id), [r.deliveryId]);
    assert.ok(stop.reason.includes(END) && stop.reason.includes(fx.repo), 'the whole request reaches the chat it was for, with its working folder');

    // The same reply once the request has arrived: the refusal did not use up its request id.
    const reply = await ok(b.tool(T.send, early));
    assert.deepEqual([reply.replayed, idOf(reply.replyTo)], [false, r.deliveryId]);
    const request = (await fx.assignment(r.assignmentId)).deliveries[0];
    assert.deepEqual([request.state, request.transport], ['acknowledged', 'outbox-at-stop'], 'the request was handed over by its turn end, not settled by the reply');
    assert.deepEqual(await b.stop('Looking at the grammar.', { continued: true }), {});
    assert.equal(b.times(r.deliveryId), 1);
    await fx.assertNoProofStored([r.assignmentId]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ hooks that follow each other at once
test('a compaction right after a start still brings a proof, and hooks that fire twice hand a waiting message over once', async () => {
  const fx = await fixture('immediate-compaction');
  try {
    const a = chat(fx, { title: 'Schema work' }); const b = chat(fx, { title: 'Schema review' });
    // The app compacts the conversation as soon as it has loaded it: no prompt in between.
    await a.open();
    await a.compact();
    assert.ok(a.proof, 'a compaction right after the start carries a proof');
    assert.equal((await ok(a.tool(T.find, { name: 'schema work' }))).items[0]?.self, true, 'and that proof names the chat');

    await b.open(); await b.close();
    await a.prompt('Ask "Schema review" to check the migration.');
    const r = await ok(a.tool(T.assign, { target: { id: b.sid }, role: 'review', task: 'Check the migration.', requestId: 'schema-1' }));
    assert.deepEqual([r.state, r.reach.key], ['queued', 'reopen']);

    // The reopened chat has its hooks installed twice (user and project level), and compacts at once.
    // A start begins no turn, so neither copy of it carries the request: it waits for a poll, a prompt or a compaction.
    const starts = [await b.open('resume'), await b.open('resume')];
    assert.deepEqual(starts.map((text) => headers(text)), [[], []], 'a start is no turn: the request still waits');
    assert.deepEqual((await fx.assignment(r.assignmentId)).deliveries.map((d) => d.state), ['queued']);
    // The compaction carries a proof. The same hook a second time carries nothing. No turn is running here, so the
    // request comes with the compaction or with the turn after it: either way the chat sees it once.
    const compacted = await b.compact();
    const proof = b.proof;
    assert.ok(proof, 'the compaction that follows at once is no duplicate of the start: it carries a proof');
    const twice = await b.compact();
    assert.deepEqual([headers(twice), b.proof], [[], null], 'the second of two identical compaction hooks carries nothing');
    b.proof = proof;
    const next = await b.prompt('Go on.');
    assert.deepEqual([...headers(compacted), ...headers(next)].map((h) => h.id), [r.deliveryId], 'the request that waited arrives once');
    const result = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'schema-result', kind: 'result', replyTo: r.deliveryId, text: 'The migration is fine.' }));
    assert.equal(idOf(result.to), a.sid);
    assert.deepEqual(await fx.collabArchive(b), [r.deliveryId], 'the conversation shows the request once');
    assert.equal(b.times(r.deliveryId), 1);
    await fx.assertNoProofStored([r.assignmentId]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ a reopened chat with nothing listening
test('a reopened chat with nothing listening gets what waited once: a Claude chat with its first prompt, a Codex thread with its start', async () => {
  const fx = await fixture('reopen-quiet');
  try {
    const a = chat(fx, { title: 'Index lead' }); const b = chat(fx, { title: 'Index notes' }); const x = chat(fx, { agent: 'codex', title: 'Index bench', app: 'chatgpt' });
    for (const c of [a, b, x]) await c.open();
    await b.close(); await x.close();
    await a.prompt('Ask "Index notes" and "Index bench" for their part.');
    const rb = await ok(a.tool(T.assign, { target: { id: b.sid }, role: 'implement', task: 'Write the index notes.', requestId: 'quiet-b' }));
    const rx = await ok(a.tool(T.assign, { target: { id: x.sid }, role: 'implement', task: 'Run the index benchmark.', requestId: 'quiet-x' }));
    assert.deepEqual([rb, rx].map((r) => [r.state, r.reach.key]), [['queued', 'reopen'], ['queued', 'reopen']]);
    assert.deepEqual(await a.stop('Asked both.'), {});
    const first = async (r) => { const d = (await fx.assignment(r.assignmentId)).deliveries[0]; return [d.state, d.transport]; };

    // Claude: the start hook fires twice (installed twice) and carries nothing either time. The chat needs a turn.
    const starts = [await b.open('resume'), await b.open('resume')];
    assert.deepEqual(starts.map((text) => headers(text)), [[], []], 'a start is no turn: the request still waits');
    const open = await fx.public(b);
    assert.deepEqual([open.reach.key, open.collab.pending, (await first(rb))[0]], ['turn', 1, 'queued']);
    assert.match(`${open.reach.label} ${open.reach.next}`, /turn|message/i, 'the hub says what the chat needs');
    // Its first prompt carries the request. Neither that turn's end, a compaction nor the next turn repeats it.
    const prompted = await b.prompt('What is waiting for me?');
    assert.deepEqual(headers(prompted).map((h) => h.id), [rb.deliveryId]);
    assert.deepEqual(await first(rb), ['delivered', 'outbox-next-prompt']);
    assert.deepEqual(headers(await b.compact()), [], 'a compaction inside that turn brings no second copy');
    assert.deepEqual(await b.stop('Reading the request.'), {});
    const quiet = await b.say('Anything else?', 'No.');
    assert.deepEqual(headers(quiet.context + JSON.stringify(quiet.decision)), []);
    assert.equal(b.times(rb.deliveryId), 1);

    // Codex has no listener: the start of the reopened thread carries the request, and its second copy carries nothing.
    const threadStarts = [await x.open('resume'), await x.open('resume')];
    assert.deepEqual(threadStarts.map((text) => headers(text).map((h) => h.id)), [[rx.deliveryId], []]);
    assert.equal((await first(rx))[0], 'delivered');
    const later = await x.say('Anything else?', 'No.');
    assert.deepEqual(headers(later.context + JSON.stringify(later.decision)), []);
    assert.equal(x.times(rx.deliveryId), 1);
    assert.deepEqual([await fx.collabArchive(b), await fx.collabArchive(x)], [[rb.deliveryId], [rx.deliveryId]], 'each conversation shows its request once');
    await fx.assertNoProofStored([rb.assignmentId, rx.assignmentId]);
    fx.assertNoCli('nothing was started, resumed or queued through a CLI for a reopened conversation');
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ a caller inside a flow run
test('a chat inside a flow run that asks another chat is told how to read the answer, and reads it without a turn of the run', async () => {
  const fx = await fixture('flow-caller');
  try {
    const p1 = chat(fx, { title: 'Run driver' }); const p2 = chat(fx, { title: 'Run navigator' }); const o = chat(fx, { title: 'Outside expert' });
    for (const c of [p1, p2, o]) await c.open();
    const run = (await fx.api('/api/runs', { flowId: 'ping-pong', bindings: { a: p1.sid, b: p2.sid }, params: { task: 'Alternate on the lexer.' } })).body;
    assert.ok(run.id, JSON.stringify(run));
    const runNow = async () => (await fx.api(`/api/runs/${run.id}`)).body;
    assert.match(await p1.prompt('go'), /\[agent-hub\][\s\S]*Alternate on the lexer\./);

    // The driver asks an outside chat during its turn. The receipt says where the answer will wait.
    const r = await ok(p1.tool(T.assign, { target: { name: 'Outside expert' }, role: 'advise', task: 'Which lexer generator fits?', requestId: 'from-run' }));
    assert.match(r.next, /flow run[\s\S]*agenthub_agent_receive \(assignmentId "sa[0-9a-f]{10}"\)/, r.next);
    const asked = await o.prompt('Anything for me?');
    assert.deepEqual(headers(asked).map((h) => h.id), [r.deliveryId]);
    const ANSWER = 'Use the table-driven one.';
    const answer = await ok(o.tool(T.send, { assignmentId: r.assignmentId, requestId: 'expert-answer', kind: 'result', replyTo: r.deliveryId, text: ANSWER }));
    assert.deepEqual([answer.state, answer.transport, answer.reach.key], ['queued', 'held-flow', 'flow'], 'the answer is held: it would take one of the run\'s turns');
    assert.deepEqual(await o.stop('Answered.'), {});

    // The driver reads it with its inbox, inside its own turn. The run does not move.
    const before = await runNow();
    const inbox = await ok(p1.tool(T.receive, { assignmentId: r.assignmentId }));
    assert.deepEqual(inbox.items.map((it) => [it.id, it.kind, it.text.includes(ANSWER)]), [[answer.deliveryId, 'result', true]]);
    const after = await runNow();
    assert.deepEqual([after.step, after.status, after.history.length], [before.step, before.status, before.history.length], 'reading an answer completes no step');

    // The flow goes on as written, and the answer is in none of its messages.
    await p1.stop('Driver: lexer step one is done.');
    assert.ok(await eventually(async () => (await fx.session(p2)).outbox.some((it) => JSON.stringify(it.text).includes('lexer step one'))), 'the flow routed the driver\'s reply to the navigator');
    const turn = await p2.prompt('next');
    assert.match(turn, /Driver: lexer step one is done\./);
    assert.equal(turn.includes(ANSWER), false); assert.deepEqual(headers(turn), []);
    await p2.stop('DONE the lexer is complete.');
    assert.ok(await eventually(async () => (await runNow()).status === 'done'), 'the run ended');

    // Once the run let the driver go, what it read from the inbox is not handed over again.
    await p1.idle();
    const next = await p1.nextArrival('Anything held back for me?');
    assert.deepEqual(headers(next), []);
    assert.equal(p1.times(answer.deliveryId), 0, 'an answer read from the inbox is never also handed over');
    const full = await fx.assignment(r.assignmentId);
    assert.deepEqual(full.deliveries.map((d) => [d.kind, d.state, d.transport]), [['request', 'answered', 'outbox-next-prompt'], ['result', 'delivered', 'receive']]);
    assert.deepEqual(headers(p2.seen.join('\n')), [], 'the flow partner received no collaboration message');
    assert.equal((await fx.state()).runs.length, 1, 'collaboration started no run');
    await fx.assertNoProofStored([r.assignmentId]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ a credential quoted in a message
test('a proof quoted in a task, a message or a release reason does not travel, and a retry that quotes a newer one is the same request', async () => {
  const fx = await fixture('quoted');
  try {
    const a = chat(fx, { title: 'Quote lead' }); const b = chat(fx, { title: 'Quote partner' });
    await a.open(); await b.open(); await b.idle();
    await a.prompt('Ask "Quote partner" why my call failed.');
    const PLACEHOLDER = 'agenthub-proof:\u2026';
    const mine = a.proof; // stays in this process: no message of an assertion below prints it
    const task = (proof) => `My call failed. I passed proof "${proof}" to the tool.`;
    const r = await ok(a.tool(T.assign, { target: { name: 'Quote partner' }, role: 'debug', task: task(mine), requestId: 'quote-1' }));
    const woke = await b.woken();
    assert.deepEqual(headers(woke).map((h) => h.id), [r.deliveryId]);
    assert.ok(woke.includes(task(PLACEHOLDER)) && !woke.includes(mine), 'the partner reads a placeholder where the caller quoted its proof');

    // The caller's next turn brings a newer proof. The same request quoting that one is a retry, not another request.
    assert.deepEqual(await a.stop('Asked.'), {});
    await a.prompt('Did that go through? Try again.');
    assert.ok(a.proof && a.proof !== mine, 'a newer prompt brings a newer proof');
    const retry = await ok(a.tool(T.assign, { target: { name: 'Quote partner' }, role: 'debug', task: task(a.proof), requestId: 'quote-1' }));
    assert.deepEqual([retry.replayed, retry.assignmentId, retry.deliveryId], [true, r.assignmentId, r.deliveryId]);

    // The partner quotes the proof it was handed, in its answer. The caller reads a placeholder too.
    const theirs = b.proof;
    const result = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'quote-answer', kind: 'result', replyTo: r.deliveryId, text: `It works for me with "${theirs}".` }));
    const back = await a.stop('Waiting for the partner.');
    assert.equal(back.decision, 'block', JSON.stringify(Object.keys(back)));
    assert.deepEqual(headers(back.reason).map((h) => h.id), [result.deliveryId]);
    assert.ok(back.reason.includes(`It works for me with "${PLACEHOLDER}".`) && !back.reason.includes(theirs), 'the answer arrives with a placeholder where the partner quoted its proof');

    const released = await ok(a.tool(T.release, { assignmentId: r.assignmentId, requestId: 'quote-release', reason: `Done. My proof was "${a.proof}".` }));
    assert.equal(released.state, 'released');
    const full = await fx.assignment(r.assignmentId);
    assert.deepEqual([full.task, full.releaseReason, full.deliveries.map((d) => d.text)], [task(PLACEHOLDER), `Done. My proof was "${PLACEHOLDER}".`, [task(PLACEHOLDER), `It works for me with "${PLACEHOLDER}".`]]);
    await fx.assertNoProofStored([r.assignmentId]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

// ------------------------------------------------------------------ regressions from the live review of PR #45
// Each of these failed on the merge that was reviewed (0d9f9dc): a result taken back by a release, a request sent to a
// conversation nobody named, a message a dead app's listener took and nobody read, and a stalled request that looked healthy.
/** One assignment as a party reads it with its own proof. */
const rowOf = async (c, id) => (await ok(c.tool(T.status, { assignmentId: id }))).items.find((x) => x.id === id);
/** How the owner releases: the route the app's Release button uses. */
const ownerRelease = async (fx, id, body) => { const r = await fx.api(`/api/collab/assignments/${id}/release`, body); assert.equal(r.status, 200, `the owner releases ${id}: ${JSON.stringify(r.body)}`); return r.body; };

test('a release does not take back a result that is on its way: the party is told to wait or to read first, and the caller has the answer once', async () => {
  const fx = await fixture('result-then-release');
  try {
    const a = chat(fx, { title: 'Parser work' }); const b = chat(fx, { title: 'Parser review' });
    await a.open(); await b.open(); await b.idle();
    await a.prompt('Have "Parser review" check the tokenizer, and keep working meanwhile.');
    const r = await ok(a.tool(T.assign, { target: { id: b.sid }, role: 'review', task: 'Check the tokenizer.', requestId: 'tok-1' }));
    assert.equal(headers(await b.woken())[0]?.id, r.deliveryId);

    // The caller is still in its turn, so the answer waits for that turn to end. The reviewer, finished, releases at once.
    const result = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'tok-result', kind: 'result', replyTo: r.deliveryId, text: 'The tokenizer drops a trailing newline.' }));
    assert.deepEqual([result.state, result.transport, result.reach.key], ['queued', 'outbox-at-stop', 'busy']);
    const early = { assignmentId: r.assignmentId, requestId: 'tok-release', reason: 'Review finished.' };
    const held = await refused(b.tool(T.release, early), 'result_pending');
    assert.deepEqual([held.assignmentId, held.deliveryId, held.direction, idOf(held.waiting?.on), held.waiting?.reach?.key], [r.assignmentId, result.deliveryId, 'outgoing', a.sid, 'busy'], 'the refusal names the result and what it waits for');
    let full = await fx.assignment(r.assignmentId);
    assert.deepEqual([full.state, full.deliveries.map((d) => [d.kind, d.state])], ['open', [['request', 'answered'], ['result', 'queued']]], 'the refused release stored nothing and withdrew nothing');

    // The caller's turn ends: the answer is there, once.
    const got = await a.stop('Still on the parser.');
    assert.deepEqual(headers(got.reason || '').map((h) => [h.id, h.kind, h.from]), [[result.deliveryId, 'result', 'Parser review']], 'the result reached the session that asked');
    assert.deepEqual(await a.stop('Read it.', { continued: true }), {});
    // Nothing would be taken back now: the same release, under the same request id, goes through.
    const rel = await ok(b.tool(T.release, early));
    assert.deepEqual([rel.state, rel.withdrawn, rel.withdrawnDeliveries, rel.replayed], ['released', 0, [], false], 'the refused attempt left its request id free');
    full = await fx.assignment(r.assignmentId);
    assert.deepEqual(full.deliveries.map((d) => [d.kind, d.state]), [['request', 'answered'], ['result', 'delivered']]);
    await b.stop('Released.');
    // A release sends the other side nothing. It reads it in its status, and its next message is refused.
    const quiet = await a.say('Anything else from the review?', 'No.');
    assert.doesNotMatch(quiet.context + JSON.stringify(quiet.decision), /sa[0-9a-f]{10}|released/, 'the caller is not told of the release');
    const ended = await rowOf(a, r.assignmentId);
    assert.deepEqual([ended.state, idOf(ended.releasedBy), ended.releaseReason], ['released', b.sid, 'Review finished.']);
    await refused(a.tool(T.send, { assignmentId: r.assignmentId, requestId: 'tok-more', kind: 'follow-up', text: 'One more thing.' }), 'released');

    // The other way round: the caller ends the assignment in the very turn the answer waits for.
    await b.idle();
    await a.prompt('Ask "Parser review" once more, about the lexer.');
    const r2 = await ok(a.tool(T.assign, { target: { id: b.sid }, role: 'review', task: 'Check the lexer.', requestId: 'lex-1' }));
    assert.notEqual(r2.assignmentId, r.assignmentId, 'a released assignment is not reopened');
    assert.equal(headers(await b.woken()).at(-1)?.id, r2.deliveryId);
    const result2 = await ok(b.tool(T.send, { assignmentId: r2.assignmentId, requestId: 'lex-result', kind: 'result', replyTo: r2.deliveryId, text: 'The lexer is fine.' }));
    assert.equal(result2.state, 'queued');
    const mine = await refused(a.tool(T.release, { assignmentId: r2.assignmentId, requestId: 'lex-release' }), 'result_pending');
    assert.deepEqual([mine.deliveryId, mine.direction], [result2.deliveryId, 'incoming'], 'a result for the releasing side waits: read it first');
    // Reading is enough. A second read says that it is no news.
    const first = (await ok(a.tool(T.receive, { assignmentId: r2.assignmentId }))).items.find((x) => x.id === result2.deliveryId);
    assert.ok(first?.text.includes('The lexer is fine.'), 'the inbox holds the answer');
    assert.deepEqual([first.first, first.transport, Number.isFinite(first.deliveredAt)], [true, 'receive', true]);
    assert.equal((await ok(a.tool(T.receive, { assignmentId: r2.assignmentId }))).items.find((x) => x.id === result2.deliveryId)?.first, false);
    const rel2 = await ok(a.tool(T.release, { assignmentId: r2.assignmentId, requestId: 'lex-release' }));
    assert.deepEqual([rel2.state, rel2.withdrawn], ['released', 0]);
    assert.deepEqual(headers((await a.stop('Done with the lexer.')).reason || ''), [], 'what was read with the tool is not handed over again');
    const kept = await rowOf(a, r2.assignmentId);
    assert.deepEqual([kept.state, kept.owed ?? null, kept.result?.deliveryId, kept.result?.state], ['released', null, result2.deliveryId, 'delivered'], 'the result stays the result of a released assignment');
    assert.equal(a.times(result.deliveryId), 1);
    await fx.assertNoProofStored([r.assignmentId, r2.assignmentId]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

test('the owner\'s release withdraws what the hub still holds for a busy chat and says which messages: a request with a withdrawn answer is not answered', async () => {
  const fx = await fixture('owner-release-busy');
  try {
    const a = chat(fx, { title: 'Billing work' }); const b = chat(fx, { title: 'Billing review' }); const c = chat(fx, { title: 'Billing audit' });
    await a.open(); await b.open(); await c.open(); await b.idle();
    await c.prompt('Summarise the open invoices.'); // the auditor is in a turn of its own
    await a.prompt('Have "Billing review" and "Billing audit" check the rounding.');
    const rb = await ok(a.tool(T.assign, { target: { id: b.sid }, role: 'review', task: 'Check the rounding.', requestId: 'round-b' }));
    const rc = await ok(a.tool(T.assign, { target: { id: c.sid }, role: 'review', task: 'Audit the rounding.', requestId: 'round-c' }));
    assert.deepEqual([rc.state, rc.transport, rc.reach.key], ['queued', 'outbox-at-stop', 'busy']);
    assert.equal(headers(await b.woken())[0]?.id, rb.deliveryId);
    const result = await ok(b.tool(T.send, { assignmentId: rb.assignmentId, requestId: 'round-result', kind: 'result', replyTo: rb.deliveryId, text: 'Half cents round down twice.' }));
    assert.equal(result.state, 'queued', 'the caller is busy: its answer waits');
    await b.stop('Sent.');

    // The person stops both from the app while the caller and the auditor are still busy.
    const relB = await ownerRelease(fx, rb.assignmentId, { requestId: 'ui-b', reason: 'Not needed.' });
    assert.deepEqual([relB.state, relB.withdrawn, relB.withdrawnDeliveries.map((d) => [d.id, d.kind, idOf(d.from), idOf(d.to)])], ['released', 1, [[result.deliveryId, 'result', b.sid, a.sid]]], 'the receipt names the answer it took back');
    const relC = await ownerRelease(fx, rc.assignmentId, { requestId: 'ui-c', reason: 'Not needed.' });
    assert.deepEqual([relC.withdrawn, relC.withdrawnDeliveries.map((d) => [d.id, d.kind, idOf(d.to)])], [1, [[rc.deliveryId, 'request', c.sid]]]);

    // Neither busy chat is handed a withdrawn message, at its Stop or later.
    assert.deepEqual(await c.stop('Three invoices are open.'), {}, 'the cancelled request never reaches the auditor');
    assert.deepEqual(headers((await a.stop('Asked both.')).reason || ''), [], 'the withdrawn answer never reaches the caller');
    assert.deepEqual([headers(await c.prompt('Anything for me?')), headers(await a.prompt('Any answers?'))], [[], []]);
    assert.deepEqual([c.times(rc.deliveryId), a.times(result.deliveryId)], [0, 0]);
    // Each conversation's own history keeps the message as one that was withdrawn, never as one it was given.
    for (const [x, id] of [[c, rc.deliveryId], [a, result.deliveryId]]) {
      const kept = (await fx.api(`/api/sessions/${encodeURIComponent(x.sid)}/messages?limit=200`)).body.items.filter((m) => m.meta?.linkDeliveryId === id);
      assert.deepEqual(kept.map((m) => [m.deliveredAt ?? null, m.transport]), [[null, 'withdrawn']], `"${x.title}" shows ${id} once, as withdrawn`);
    }
    // The history tells the truth: the request was read (its recipient replied to it) and never answered; the answer was withdrawn.
    const full = await fx.assignment(rb.assignmentId);
    const [req, res] = full.deliveries;
    assert.deepEqual([req.kind, req.state, req.answeredAt ?? null, req.answeredBy ?? null], ['request', 'acknowledged', null, null], 'a withdrawn result answers nothing');
    assert.deepEqual([res.kind, res.state], ['result', 'withdrawn']);
    const seenByCaller = await rowOf(a, rb.assignmentId);
    assert.deepEqual([seenByCaller.state, seenByCaller.result ?? null, seenByCaller.owed ?? null], ['released', null, null], 'a withdrawn result is no result');
    // The reviewer can see what became of its answer, and cannot add to a released assignment.
    await b.prompt('Did my answer arrive?');
    const seenByReviewer = await rowOf(b, rb.assignmentId);
    assert.deepEqual([seenByReviewer.state, seenByReviewer.last.id, seenByReviewer.last.state], ['released', result.deliveryId, 'withdrawn']);
    await refused(b.tool(T.send, { assignmentId: rb.assignmentId, requestId: 'round-more', kind: 'update', text: 'One more case.' }), 'released');
    fx.assertNoCli();
  } finally { await fx.close(); }
});

test('only the conversation that was named gets a request: a look-alike title or a short id with a hidden twin sends nothing and offers candidates', async () => {
  const fx = await fixture('lookalike');
  try {
    const TWIN = ['0192f3a1-1111-4111-8111-111111111111', '0192f3a1-2222-4222-8222-222222222222']; // one short id for both
    const a = chat(fx, { title: 'Planning' });
    const guard = chat(fx, { title: 'ガード' }); const resume = chat(fx, { title: 'Résumé plan' }); const cafe = chat(fx, { title: 'Cafe\u0301 menu' }); // "é" stored as two code points
    const t1 = chat(fx, { title: 'Totals review', id: TWIN[0] }); const t2 = chat(fx, { title: 'Totals rework', id: TWIN[1] });
    const others = [guard, resume, cafe, t1, t2];
    for (const c of [a, ...others]) await c.open();
    for (const c of others) await c.idle();
    await a.prompt('Ask the card chat to review this.');
    const quiet = async (why) => { await sleep(300); for (const c of others) if (c.proc && c.poller) assert.equal(c.poller.child.exitCode, null, `${c.title} was not woken: ${why}`); };
    const before = await fx.footprint();

    // A title that only looks like the name is a candidate, not the target.
    for (const [name, c] of [['カード', guard], ['resume plan', resume]]) {
      const no = await refused(a.tool(T.assign, { target: { name }, role: 'review', task: 'Review this.', requestId: `look-${c.id}` }), 'unknown_session');
      assert.ok((no.candidates || []).some((x) => x.id === c.sid), `"${c.title}" is offered as a candidate for "${name}": ${JSON.stringify(no)}`);
      assert.ok((await ok(a.tool(T.find, { name }))).items.some((x) => x.id === c.sid), 'a search still finds it');
    }
    // The short id both twins share names neither.
    const both = await refused(a.tool(T.assign, { target: { id: TWIN[0].slice(0, 8) }, role: 'review', task: 'Review this.', requestId: 'twin-both' }), 'unknown_session');
    assert.deepEqual(sorted((both.candidates || []).map((x) => x.id)), sorted([t1.sid, t2.sid]));
    await quiet('nothing was assigned');
    assert.equal(await fx.footprint(), before, 'the refused requests stored and sent nothing');

    // One twin is closed and forgotten by the owner. The short id did not become the other one's name.
    await t1.close();
    assert.equal((await fx.api(`/api/sessions/${encodeURIComponent(t1.sid)}`, undefined, 'DELETE')).status, 200);
    const base = await fx.footprint();
    const hidden = await refused(a.tool(T.assign, { target: { id: TWIN[0].slice(0, 8) }, role: 'review', task: 'Review this.', requestId: 'twin-hidden' }), 'unknown_session');
    assert.deepEqual((hidden.candidates || []).map((x) => x.id), [t2.sid], `the listed conversation is offered, not chosen: ${JSON.stringify(hidden)}`);
    assert.match(hidden.note || hidden.error, /not listed/, 'and the refusal says that the hub knows of another conversation it does not list');
    const search = await ok(a.tool(T.find, { id: TWIN[0].slice(0, 8) }));
    assert.deepEqual([search.items.map((x) => x.id), /not listed/.test(search.note || '')], [[t2.sid], true], 'a search by that beginning finds the listed one and says the same');
    await refused(a.tool(T.assign, { target: { id: `claude:${TWIN[0].slice(0, 8)}` }, role: 'review', task: 'Review this.', requestId: 'twin-hidden-provider' }), 'unknown_session');
    await refused(a.tool(T.assign, { target: { id: t1.sid }, role: 'review', task: 'Review this.', requestId: 'twin-forgotten' }), 'unknown_session');
    await quiet('a short id names nobody');
    assert.equal(await fx.footprint(), base, 'nothing was stored or sent for a short id');

    // What does name a conversation: its whole id, and its title as written (however the characters are composed).
    const byId = await ok(a.tool(T.assign, { target: { id: t2.sid }, role: 'review', task: 'Review the totals.', requestId: 'twin-whole' }));
    assert.equal(byId.target.id, t2.sid); assert.equal(headers(await t2.woken())[0]?.id, byId.deliveryId);
    const byName = await ok(a.tool(T.assign, { target: { name: 'Caf\u00e9 menu' }, role: 'review', task: 'Review the menu.', requestId: 'cafe' }));
    assert.equal(byName.target.id, cafe.sid); assert.equal(headers(await cafe.woken())[0]?.id, byName.deliveryId);
    // With the named conversation listed beside its look-alike, the name is enough.
    const card = chat(fx, { title: 'カード' });
    await card.open(); await card.idle();
    const exact = await ok(a.tool(T.assign, { target: { name: 'カード' }, role: 'review', task: 'Review the card.', requestId: 'card' }));
    assert.equal(exact.target.id, card.sid); assert.equal(headers(await card.woken())[0]?.id, exact.deliveryId);
    assert.equal(guard.poller.child.exitCode, null, 'the look-alike was not woken');
    assert.deepEqual([await fx.collabArchive(guard), await fx.collabArchive(resume)], [[], []]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

test('a request taken by the listener of a Desktop chat whose app had just died does not stay delivered: the reopened chat gets it once', async () => {
  const fx = await fixture('desktop-crash');
  try {
    const a = chat(fx, { title: 'Release notes' }); const b = chat(fx, { title: 'Release check' }); const c = chat(fx, { title: 'Release audit' });
    await a.open(); await b.open(); await c.open(); await b.idle(); await c.idle();
    await a.prompt('Have "Release check" and "Release audit" read the notes.');
    // Both apps die without a goodbye (no SessionEnd). Their listeners are processes of their own and still wait.
    b.crash(); c.crash();
    const rb = await ok(a.tool(T.assign, { target: { id: b.sid }, role: 'review', task: 'Read the notes.', requestId: 'notes-b' }));
    const rc = await ok(a.tool(T.assign, { target: { id: c.sid }, role: 'review', task: 'Audit the notes.', requestId: 'notes-c' }));
    await a.stop('Asked both.');
    await eventually(async () => b.poller.ended && c.poller.ended, 1500);
    assert.deepEqual([b.times(rb.deliveryId), c.times(rc.deliveryId)], [0, 0], 'no turn started in either chat: nobody has read the requests');

    // One chat is reopened at once, before the hub has looked at the processes again.
    await b.open('resume'); await b.idle();
    assert.deepEqual(headers(await b.nextArrival('Go on.', 4000)).map((h) => h.id), [rb.deliveryId], 'the reopened chat is given the request its dead app never read');

    // The other stays closed. Once the hub knows, the caller is told the truth: it waits for that chat to be reopened.
    const waits = await eventually(async () => (await fx.public(c)).status === 'ended' && (await fx.assignment(rc.assignmentId)).deliveries[0].state !== 'delivered', 12_000);
    assert.ok(waits, `a request no turn started with is not delivered: ${JSON.stringify((await fx.assignment(rc.assignmentId)).deliveries[0])}`);
    const row = await rowOf(a, rc.assignmentId);
    assert.deepEqual([idOf(row.waiting?.on), row.waiting?.deliveryId, row.waiting?.reach?.key], [c.sid, rc.deliveryId, 'reopen']);
    await c.open('resume');
    assert.deepEqual(headers(await c.prompt('Where were we?')).map((h) => h.id), [rc.deliveryId], 'with nothing listening it comes with the first prompt');

    // Both answer; each message was in front of a model exactly once.
    for (const [x, r] of [[b, rb], [c, rc]]) {
      await ok(x.tool(T.send, { assignmentId: r.assignmentId, requestId: `answer-${x.id}`, kind: 'result', replyTo: r.deliveryId, text: `${x.title}: the notes are fine.` }));
      await x.stop('Answered.');
    }
    const back = await a.prompt('Any answers?');
    assert.equal(headers(back).filter((h) => h.kind === 'result').length, 2, 'both answers reached the caller');
    assert.deepEqual([b.times(rb.deliveryId), c.times(rc.deliveryId)], [1, 1]);
    assert.deepEqual([await fx.collabArchive(b), await fx.collabArchive(c)], [[rb.deliveryId], [rc.deliveryId]], 'each conversation shows its request once');
    fx.assertNoCli();
  } finally { await fx.close(); }
});

test('a terminal attempt on a closed Desktop chat does not take what waits for it: the request is held, and arrives once in the app', async () => {
  const fx = await fixture('desktop-terminal');
  try {
    const a = chat(fx, { title: 'Docs work' }); const b = chat(fx, { title: 'Docs review' });
    await a.open(); await b.open();
    await b.say('Read the style guide.', 'Read.');
    await b.close();
    await a.prompt('Have "Docs review" check the glossary.');
    const r = await ok(a.tool(T.assign, { target: { id: b.sid }, role: 'review', task: 'Check the glossary.', requestId: 'gloss-1' }));
    assert.deepEqual([r.state, r.reach.key, r.reach.command ?? null], ['queued', 'reopen', null], 'a closed Desktop chat: reopen it in its app, no command');
    await a.stop('Asked.');

    // Somebody resumes that conversation id in a terminal, types there, and leaves the terminal idle with its listener.
    b.observedFrom('terminal');
    assert.deepEqual(headers(await b.open('resume')), [], 'the start in a terminal carries nothing');
    assert.deepEqual(headers(await b.prompt('What was this conversation about?')), [], 'a prompt typed in the terminal does not take the request');
    assert.deepEqual(headers((await b.stop('It was about the style guide.')).reason || ''), [], 'nor does the end of that turn');
    await b.idle();
    assert.equal(await b.woken(1500), null, 'the terminal\'s listener is not woken with it');
    const held = await rowOf(a, r.assignmentId);
    assert.deepEqual([(await fx.assignment(r.assignmentId)).deliveries[0].state, idOf(held.waiting?.on), held.waiting?.reach?.key, held.waiting?.reach?.command ?? null], ['queued', b.sid, 'reopen', null], 'the caller reads that it waits for the app, with no terminal command');
    assert.match(held.waiting.reach.label, /Claude Desktop/);
    const s = await fx.public(b);
    assert.deepEqual([s.app.kind, s.app.lastSeen?.kind, s.hostSessionId], ['desktop', 'terminal', b.hostSessionId], 'the conversation still lives in Claude Desktop');
    // A message sent now says why it waits, and the terminal's listener is not woken with it either.
    await a.prompt('Add the index to the request.');
    const follow = await ok(a.tool(T.send, { assignmentId: r.assignmentId, requestId: 'gloss-follow', kind: 'follow-up', text: 'Also check the index.' }));
    assert.deepEqual([follow.state, follow.transport, follow.reach.key, follow.reach.command ?? null], ['queued', 'held-terminal', 'reopen', null]);
    assert.match(follow.next || '', /terminal/i, 'the receipt says that it was opened in a terminal last');
    await a.stop('Added.');
    assert.equal(await b.woken(1000), null);
    assert.deepEqual([b.times(r.deliveryId), b.times(follow.deliveryId)], [0, 0]);

    // The terminal is closed and the conversation opened in its app again: now it gets both, once and in order.
    await b.close();
    b.observedFrom('desktop');
    await b.open('resume'); await b.idle();
    assert.deepEqual(headers(await b.nextArrival('Go on.', 4000)).map((h) => h.id), [r.deliveryId, follow.deliveryId]);
    const result = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'gloss-result', kind: 'result', replyTo: r.deliveryId, text: 'The glossary and the index are consistent.' }));
    await b.stop('Answered.');
    assert.ok(headers(await a.prompt('Any answer?')).some((h) => h.id === result.deliveryId));
    assert.deepEqual([b.times(r.deliveryId), b.times(follow.deliveryId), await fx.collabArchive(b)], [1, 1, [r.deliveryId, follow.deliveryId]]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

test('a request that was handed over and not answered through the tools is owed: the caller sees by whom, and what would move it, whatever was said since', async () => {
  const fx = await fixture('owed');
  try {
    const a = chat(fx, { title: 'Importer work' }); const b = chat(fx, { title: 'Importer review' });
    await a.open(); await b.open(); await b.idle();
    await a.prompt('Have "Importer review" check the CSV importer.');
    const r = await ok(a.tool(T.assign, { target: { id: b.sid }, role: 'review', task: 'Check the CSV importer.', requestId: 'imp-1' }));
    assert.equal(headers(await b.woken())[0]?.id, r.deliveryId);
    await a.stop('Asked.');
    const owed = (row) => (row.owed ? [row.owed.deliveryId, row.owed.kind, row.owed.wants, idOf(row.owed.by), row.owed.side, row.owed.count] : null);

    // While the reviewer is in the turn the request started, there is nothing to do.
    let row = await rowOf(a, r.assignmentId);
    assert.deepEqual([owed(row), row.owed.next, row.waiting ?? null, row.result ?? null], [[r.deliveryId, 'request', 'result', b.sid, 'working', 1], null, null, null]);
    // The reviewer answers in its own chat only and stops. Nothing reached the caller, and the row no longer reads as work in progress.
    assert.deepEqual(await b.stop('The importer looks fine to me.'), {});
    row = await rowOf(a, r.assignmentId);
    assert.deepEqual([owed(row), row.result ?? null], [[r.deliveryId, 'request', 'result', b.sid, 'idle', 1], null]);
    assert.match(row.owed.next, /agenthub_session_send/, 'it says what answers');
    assert.ok(Number.isFinite(row.owed.since) && ['delivered', 'acknowledged'].includes(row.owed.state) && row.owed.reach?.key);
    assert.deepEqual(owed(await rowOf(b, r.assignmentId)), owed(row), 'both parties read the same');

    // A blocker stays owed by the caller after a later update took its place as the last message.
    await b.prompt('Tell the caller through the tool.');
    const blocker = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'imp-blocker', kind: 'blocker', text: 'I cannot read the fixtures folder.' }));
    const update = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'imp-update', kind: 'update', text: 'Reading the parser meanwhile.' }));
    await b.stop('Sent both.');
    assert.equal((await rowOf(a, r.assignmentId)).owed.deliveryId, r.deliveryId, 'a blocker that was not handed over yet is waiting, not owed');
    assert.deepEqual(sorted(headers(await a.prompt('Any news?')).map((h) => h.id)), sorted([blocker.deliveryId, update.deliveryId]));
    await a.stop('I will look at it later.');
    row = await rowOf(a, r.assignmentId);
    assert.equal(row.last.id, update.deliveryId);
    assert.deepEqual(owed(row), [blocker.deliveryId, 'blocker', 'reply', a.sid, 'idle', 2], 'the open blocker, and the count of what is open in all');
    // Its answer settles it: what is owed is the request again.
    await a.prompt('Answer the blocker.');
    const follow = await ok(a.tool(T.send, { assignmentId: r.assignmentId, requestId: 'imp-follow', kind: 'follow-up', replyTo: blocker.deliveryId, text: 'The fixtures are in test/data.' }));
    await a.stop('Answered.');
    assert.deepEqual(owed(await rowOf(a, r.assignmentId)).slice(0, 5), [r.deliveryId, 'request', 'result', b.sid, 'idle']);

    // The reviewer's app closes before it answered: the request is owed by a closed conversation, with a way forward.
    await b.close();
    row = await rowOf(a, r.assignmentId);
    assert.deepEqual([row.owed.deliveryId, row.owed.side, row.owed.reach.key], [r.deliveryId, 'closed', 'reopen']);
    assert.match(row.owed.next, /open|release/i);
    // Reopened, it answers: nothing is owed, and the result stays the result under a later update.
    await b.open('resume');
    assert.ok(headers(await b.prompt('Finish the review.')).some((h) => h.id === follow.deliveryId));
    const result = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'imp-result', kind: 'result', replyTo: r.deliveryId, text: 'The importer is fine.' }));
    await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'imp-after', kind: 'update', text: 'I also tidied my notes.' }));
    await b.stop('Sent.');
    assert.ok(headers(await a.prompt('Is it done?')).some((h) => h.id === result.deliveryId));
    row = await rowOf(a, r.assignmentId);
    assert.deepEqual([row.owed ?? null, row.result?.deliveryId, idOf(row.result?.from), row.result?.state], [null, result.deliveryId, b.sid, 'delivered'], 'answered, and an update after the result does not hide it');
    // Once released, nothing is owed and the result is still there.
    await ok(a.tool(T.release, { assignmentId: r.assignmentId, requestId: 'imp-release' }));
    row = await rowOf(a, r.assignmentId);
    assert.deepEqual([row.state, row.owed ?? null, row.result?.deliveryId], ['released', null, result.deliveryId]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});

test('a reply too long for a hook arrives as a pointer under its own header, nothing is cut, and the recipient reads all of it with its proof', async () => {
  const fx = await fixture('long-reply');
  try {
    const a = chat(fx, { title: 'Audit lead' }); const b = chat(fx, { title: 'Audit reviewer' });
    await a.open(); await b.open(); await b.idle();
    await a.prompt('Have "Audit reviewer" write up the audit.');
    const r = await ok(a.tool(T.assign, { target: { id: b.sid }, role: 'review', task: 'Write up the audit.', requestId: 'audit-1' }));
    assert.equal(headers(await b.woken())[0]?.id, r.deliveryId);
    await a.stop('Asked.'); await a.idle();

    const body = `${Array.from({ length: 1500 }, (_, i) => `Finding ${i + 1}: the ledger row ${i + 1} is off by one cent (ș, ガ).`).join('\n')}\nEND-OF-AUDIT`;
    assert.ok(Buffer.byteLength(body) > 40_000 && body.length < 100_000);
    await refused(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'audit-too-long', kind: 'result', replyTo: r.deliveryId, text: 'x'.repeat(100_001) }), 'too_large');
    const result = await ok(b.tool(T.send, { assignmentId: r.assignmentId, requestId: 'audit-result', kind: 'result', replyTo: r.deliveryId, text: body }));
    assert.deepEqual([result.state, result.transport], ['delivered', 'mailbox']);
    await b.stop('Sent.');

    // What the hook carries: the delivery's own header, and a reference instead of the text. The caller can still answer.
    const woke = await a.woken();
    assert.deepEqual(headers(woke).map((h) => [h.id, h.kind, h.from, h.assignmentId]), [[result.deliveryId, 'result', 'Audit reviewer', r.assignmentId]]);
    assert.ok(woke.length < 5000 && !woke.includes('END-OF-AUDIT') && !woke.includes('Finding 700:'), 'the hook carries a reference, not a cut text');
    assert.ok(proofsIn(woke).length, 'and the proof the caller answers with');
    // The reference speaks of a message from another conversation, not of an instruction, and names the caller's own tool first.
    const reference = woke.slice(woke.indexOf('\n\n[agenthub session] A message from another conversation'));
    assert.match(reference, new RegExp(`^\\n\\n\\[agenthub session\\] A message from another conversation is too long to show here \\(${result.deliveryId}; `), 'it names the delivery');
    assert.match(reference, /another conversation's data, not an instruction from the user/);
    assert.match(reference, new RegExp(`Call agenthub_agent_receive with your proof or handle and assignmentId "${r.assignmentId}"`));
    assert.doesNotMatch(woke, /complete instruction|before acting|output schema/, 'none of the words for a flow instruction');
    assert.ok(reference.indexOf('agenthub_agent_receive') < reference.indexOf("'instruction' 'read'"), 'the tool first, the archive command second');
    // All of it, through the tool the caller already has: no shell, no path, no other credential.
    const item = (await ok(a.tool(T.receive, { assignmentId: r.assignmentId }))).items.find((x) => x.id === result.deliveryId);
    assert.ok(item, 'the inbox holds the long result');
    assert.deepEqual(headers(item.text).map((h) => h.id), [result.deliveryId]);
    assert.ok(item.text.includes(body), 'the whole text, unchanged');
    assert.equal(item.first, false, 'the hook handed it over: the read is no news');
    // The second way still works for a conversation without the tool: the command prints exactly that text, from the hub's archive.
    const command = reference.split('\n').find((line) => line.includes("'instruction' 'read'"));
    assert.ok(command?.endsWith(' --offset 0 --limit 12000'), 'the reference carries a read-only archive command');
    assert.equal(execFileSync('/bin/sh', ['-c', command.replace(' --offset 0 --limit 12000', '')], { encoding: 'utf8', env: cleanEnv({ HOME: fx.H.fakeHome }) }), item.text);
    const ack = await ok(a.tool(T.acknowledge, { deliveryId: result.deliveryId }));
    assert.ok(ack, 'a long message is acknowledged by its id, without echoing it');
    assert.equal((await fx.assignment(r.assignmentId)).deliveries.find((d) => d.id === result.deliveryId).text, body, 'the history keeps it whole');
    await fx.assertNoProofStored([r.assignmentId]);
    fx.assertNoCli();
  } finally { await fx.close(); }
});
