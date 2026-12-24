import { startCodeHub as startHub } from '../code-fixture.mjs';
// Boards (docs/api.md: Boards), slice 1: migration 12; posts stamped from a flow role, a self-enrolled coordinator, its
// worker and the owner; scope defaults and refusals; repositories from the session's checkout or an explicit list; paging,
// filters and replay; same-scope supersession and its race; retraction; closed boards; the expiry backstop; the
// no-authority wrapper; nothing emitted on write; the bridge tools over stdio; the SessionStart sentence; and a handle
// revoked while Git runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { makeRepo, sleep } from '../helpers.mjs';
import { Db, MIGRATION_SQL, SCHEMA_VERSION } from '../../server/core/db.mjs';
import { Board, BOARD_PREFIX, BOARD_SENTENCE } from '../../server/core/board.mjs';
import { normalizeRemote } from '../../server/integrations/git.mjs';
import { BRIDGE_VERSION } from '../../mcp/agenthub-mcp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-boardbin-'));
for (const agent of ['claude', 'codex']) {
  const f = path.join(BIN, agent);
  fs.writeFileSync(f, `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, 'test', 'fake-agent.mjs')}" ${agent} "$@"\n`);
  fs.chmodSync(f, 0o755);
}
const QUEUE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-boardqueue-'));
const ENV = { PATH: `${BIN}:/usr/bin:/bin`, AGENTHUB_HOLD_SECONDS: '20', AGENTHUB_AGENT_RECONCILE_SECONDS: '1', AGENTHUB_LAUNCH_TIMEOUT_SECONDS: '3', FAKE_QUEUE_DIR: QUEUE_DIR };
const credential = crypto.randomBytes(32).toString('hex');
const tmpdir = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-board-')));
const git = (dir, args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
const headOf = (dir) => git(dir, ['rev-parse', 'HEAD']);
const ticketIn = (text) => String(text).match(/agenthub-bootstrap:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)?.[0] || null;
const tokenIn = (text) => (String(text).match(/agenthub-enroll:[A-Za-z0-9_.-]+/g) || []).at(-1) || null;
const agentOf = (st, id) => st.agents?.find((a) => a.id === id);
const outboxOf = async (H, sid) => (await H.api(`/api/sessions/${sid}`)).body.outbox;
const argsOf = (dir, agent) => { try { return JSON.parse(fs.readFileSync(path.join(dir, `fake-${agent}-args.json`), 'utf8')); } catch { return null; } };
const rid = () => `r-${crypto.randomUUID()}`;
const mentions = (text, needle) => String(text).split(needle).length - 1;

/** A hub whose home carries the bridge credential and the fake CLIs on PATH; `client` calls as the installed bridge would. */
async function hubWithCredential({ env = {}, withCredential = true } = {}) {
  const home = tmpdir();
  fs.mkdirSync(path.join(home, 'hub', 'mcp'), { recursive: true });
  if (withCredential) fs.writeFileSync(path.join(home, 'hub', 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(home, 'inventory.json'), JSON.stringify({ task: 'board-slice-1-tests', root: home, liveHubUsed: false, processes: 'the hub child and the fake agents it launches; the test stops them', cleanup: 'stop the hub, then remove this exact root' }));
  const H = await startHub({ home, env: { ...ENV, ...env } });
  const client = async (p, body, method = body ? 'POST' : 'GET', handle = null) => {
    const r = await fetch(`${H.base}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}`, ...(handle ? { 'x-agenthub-session': handle } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  };
  const done = async () => { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); };
  // Readers for `listed`: the owner (loopback, no credential) and a handle through the bridge credential.
  const owner = (p) => H.api(p);
  const as = (handle) => (p) => client(p, null, 'GET', handle);
  return { H, home, hubHome: path.join(home, 'hub'), client, owner, as, done };
}
/** An ordinary session enrolls itself as a coordinator through the ticket of its SessionStart hook. */
async function enrollTicket(H, client, { runtime = 'claude', sid, cwd }) {
  const r = await H.hook(runtime, sid, 'SessionStart', { source: 'startup', cwd });
  const context = r.body.hookSpecificOutput?.additionalContext || '';
  const ticket = ticketIn(context); assert.ok(ticket, `${sid} gets a ticket: ${context.slice(0, 200)}`);
  const e = await client('/api/mcp/agent-enroll', { ticket, requestId: `enroll-${sid}` }); assert.equal(e.status, 200, JSON.stringify(e.body));
  return { handle: e.body.handle, agent: e.body.agent, context, receipt: e.body };
}
/** Spawn a fake worker from a coordinator and connect it: its id, task and handle. */
async function spawnWorker(H, client, handle, { runtime = 'claude', dir, requestId, prompt = 'Do the task.' }) {
  const r = await client('/api/agents/spawn', { requestId, runtime, prompt, cwd: dir }, 'POST', handle); assert.equal(r.status, 200, JSON.stringify(r.body));
  const st = await H.until((s) => agentOf(s, r.body.agentId)?.state === 'working', 15000);
  assert.equal(agentOf(st, r.body.agentId)?.state, 'working', `the fake worker registered: ${JSON.stringify(agentOf(st, r.body.agentId))}`);
  const token = tokenIn(argsOf(dir, runtime)?.prompt); assert.ok(token, 'the worker prompt carries its enrollment');
  const c = await client('/api/mcp/connect', { token, requestId: `connect-${requestId}` }); assert.equal(c.status, 200, JSON.stringify(c.body));
  return { agentId: r.body.agentId, taskId: r.body.taskId, handle: c.body.handle };
}
const post = (client, handle, body = {}) => client('/api/board', { requestId: rid(), kind: 'learning', title: 'A learning', body: 'Something true about this repository.', ...body }, 'POST', handle);
const listed = async (api, query = '') => { const r = await api(`/api/board${query ? `?${query}` : ''}`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const ids = (page) => page.items.map((p) => p.id);

test('migration 12 upgrades a version-11 database and keeps its agent rows; boards start empty', (t) => {
  const root = tmpdir();
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'board-migration-12', root, paths: ['state.db'], processes: [], liveHubUsed: false, cleanup: 'Close this fixture database and remove this exact root.' }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.db');
  const old = new DatabaseSync(file);
  try {
    old.exec('PRAGMA foreign_keys = OFF; BEGIN');
    for (let i = 0; i < 11; i++) old.exec(MIGRATION_SQL[i]);
    old.exec('PRAGMA user_version = 11; COMMIT; PRAGMA foreign_keys = ON');
    old.prepare('INSERT INTO agents (id,runtime,role,owner_id,cwd,label,state,created_at,data) VALUES (?,?,?,?,?,?,?,?,?)').run('ag1', 'claude', 'coordinator', 'owner', root, 'agenthub:coordinator:ag1', 'registered', 1, '{}');
  } finally { old.close(); }
  const db = new Db(file);
  try {
    assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION); assert.ok(SCHEMA_VERSION >= 12);
    const tables = db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'board_%' ORDER BY name").all().map((r) => r.name);
    assert.deepEqual(tables, ['board_confirmations', 'board_post_repos', 'board_posts', 'board_repo_checks', 'board_votes']);
    assert.equal(db.agent('ag1').label, 'agenthub:coordinator:ag1');
    assert.deepEqual(db.boardPosts({ scope: 'shared' }).items, []);
  } finally { db.close(); }
});

test('normalizeRemote maps scp-like, ssh, https and bare forms to host/owner/name and refuses noise', () => {
  for (const url of ['git@github.com:o/n.git', 'ssh://git@github.com/o/n', 'ssh://git@github.com:22/o/n.git', 'https://github.com/o/n', 'https://user@github.com/o/n.git/', 'GitHub.com/o/n', 'github.com/o/n.git']) assert.equal(normalizeRemote(url), 'github.com/o/n', url);
  for (const bad of ['', '   ', 'nonsense', 'o', null, 42, 'has space/o/n']) assert.equal(normalizeRemote(bad), null, String(bad));
});

test('concurrent retries of one correction replay before rechecking the superseded tip', async (t) => {
  const db = new Db(':memory:'); t.after(() => db.close());
  const board = new Board({ db });
  const seed = await board.post(null, { requestId: 'seed', kind: 'learning', title: 'Seed', body: 'Original.' });
  const correction = { requestId: 'correction', kind: 'learning', title: 'Correction', body: 'Corrected.', supersedes: seed.post.id };
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const placeOf = board.placeOf.bind(board);
  board.placeOf = async (...args) => { await gate; return placeOf(...args); };
  const pending = [board.post(null, correction), board.post(null, correction), board.post(null, correction)];
  release();
  const results = await Promise.all(pending);
  assert.equal(new Set(results.map((r) => r.post.id)).size, 1);
  assert.equal(results.filter((r) => r.replayed).length, 2);
  assert.equal(db.boardPost(seed.post.id).supersededBy, results[0].post.id);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM board_posts').get().n, 2);
});

test('a flow role\'s request ids belong to its run: the same session posts anew in a later run and replays only its own', async (t) => {
  const db = new Db(':memory:'); t.after(() => db.close());
  const board = new Board({ db, identity: { revalidate: (who) => who }, run: (id) => ({ id, status: 'running' }) });
  const role = (runId) => ({ handleId: `h-${runId}`, runId, role: 'implementer', sessionId: 'claude:same-session' });
  const body = { requestId: 'one', kind: 'note', title: 'Private', body: 'Run A only.' };
  const original = await board.post(role('run-a'), body);
  // The same session, bound to a later run, reuses the id: a new post on that run's board, never run A's.
  const later = await board.post(role('run-b'), { ...body, body: 'Run B only.' });
  assert.equal(later.replayed, false); assert.notEqual(later.post.id, original.post.id);
  assert.equal(later.post.scopeName, 'run:run-b'); assert.equal(later.post.body, 'Run B only.');
  assert.equal(later.post.requestId, 'one', 'a reader sees the id the author sent');
  assert.equal(original.post.requestId, 'one');
  // Within a run the id still names one request, whatever the retry asks for.
  const again = await board.post(role('run-b'), { ...body, scope: 'shared', kind: 'learning' });
  assert.equal(again.replayed, true); assert.equal(again.post.id, later.post.id);
  const retry = await board.post(role('run-a'), body);
  assert.equal(retry.replayed, true); assert.equal(retry.post.id, original.post.id); assert.equal(retry.post.body, 'Run A only.');
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM board_posts').get().n, 2);
});

test('boards over HTTP: stamping from a role, a self-enrolled coordinator and its worker; scope defaults and refusals; repositories; supersession; retraction; closed boards; nothing emitted', async () => {
  const { H, client, owner, as, done } = await hubWithCredential();
  const work = tmpdir();
  const repoA = makeRepo(path.join(work, 'repoA'));
  const repoB = makeRepo(path.join(work, 'repoB')); git(repoB, ['remote', 'add', 'origin', 'git@github.com:o/n.git']);
  const repoC = makeRepo(path.join(work, 'repoC')); git(repoC, ['remote', 'add', 'origin', 'https://github.com/o/m.git']);
  let C = null, D = null;
  try {
    // ---- a flow role: the implementer of an MCP run whose session works in repoA
    for (const sid of ['bi', 'br']) await H.hook('claude', sid, 'SessionStart', { source: 'startup', cwd: repoA });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:bi', reviewer: 'claude:br' }, params: { task: 'Board test task' }, artifacts: 'mcp' })).body;
    assert.ok(run.id, JSON.stringify(run));
    const tokenI = tokenIn((await outboxOf(H, 'claude:bi')).map((it) => it.text).join('\n')); assert.ok(tokenI, 'the implementer got its enrollment');
    const handleI = (await client('/api/mcp/connect', { token: tokenI, requestId: 'ci' })).body.handle; assert.ok(handleI);
    let r = await post(client, handleI, { kind: 'status', title: 'Started', body: 'Working on the task.', tags: ['progress'], paths: ['src/a.js'] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const roleStatus = r.body.post;
    assert.equal(r.body.replayed, false);
    assert.equal(roleStatus.scope, 'run'); assert.equal(roleStatus.scopeId, run.id); assert.equal(roleStatus.role, 'implementer'); assert.equal(roleStatus.label, 'implementer');
    assert.equal(roleStatus.agentId, null); assert.equal(roleStatus.runtime, 'claude'); assert.equal(roleStatus.sessionId, 'claude:bi'); assert.equal(roleStatus.authorKey, 'claude:bi');
    assert.equal(roleStatus.cwd, repoA); assert.equal(roleStatus.expiresAt, null, 'private posts never expire');
    assert.equal(roleStatus.repos.length, 1); assert.equal(roleStatus.repos[0].root, repoA); assert.equal(roleStatus.repos[0].commit, headOf(repoA)); assert.equal(roleStatus.repos[0].branch, run.gitPlan.branch); assert.equal(roleStatus.repos[0].remote, `local:${repoA}`);
    assert.equal(roleStatus.workspace, work); assert.equal(roleStatus.org, null);
    // the role's refusals: another kind of board, another run, a private kind on the shared board, a pin on a private board, stamped fields
    r = await post(client, handleI, { scope: 'tree:x' }); assert.equal(r.status, 403); assert.equal(r.body.code, 'not_agent');
    r = await post(client, handleI, { scope: 'run:other' }); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_run');
    r = await post(client, handleI, { scope: 'shared', kind: 'task' }); assert.equal(r.status, 400); assert.equal(r.body.code, 'kind');
    r = await post(client, handleI, { kind: 'poem' }); assert.equal(r.status, 400); assert.equal(r.body.code, 'kind');
    r = await post(client, handleI, { pinned: true }); assert.equal(r.status, 400); assert.equal(r.body.code, 'pinned');
    r = await post(client, handleI, { scope: 'nope' }); assert.equal(r.status, 400); assert.equal(r.body.code, 'scope');
    for (const field of ['runId', 'agentId', 'sessionId', 'commit']) { r = await post(client, handleI, { [field]: 'x' }); assert.equal(r.status, 400, field); assert.equal(r.body.code, 'stamped_field'); assert.equal(r.body.field, field); }
    r = await post(client, handleI, { title: 'x'.repeat(121) }); assert.equal(r.status, 413); assert.equal(r.body.code, 'too_large');
    r = await post(client, handleI, { tags: ['Bad Tag'] }); assert.equal(r.status, 400); assert.equal(r.body.code, 'tags');
    r = await post(client, handleI, { paths: ['../etc'] }); assert.equal(r.status, 400); assert.equal(r.body.code, 'paths');
    r = await post(client, handleI, { evidence: [{ type: 'url', url: 'ftp://x' }] }); assert.equal(r.status, 400); assert.equal(r.body.code, 'evidence');
    r = await post(client, handleI, { requestId: '' }); assert.equal(r.status, 400); assert.equal(r.body.code, 'request_id');
    // an explicit shared learning from inside a run expires after the backstop
    r = await post(client, handleI, { scope: 'shared', title: 'Shared from the run' }); assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.post.scope, 'shared'); assert.ok(r.body.post.expiresAt > r.body.post.createdAt);
    // no handle at all: the client credential is refused before any board code runs
    r = await client('/api/board', { requestId: rid(), kind: 'learning', title: 't', body: 'b' }); assert.equal(r.status, 401); assert.equal(r.body.code, 'handle_required');

    // ---- a self-enrolled coordinator in repoB (origin on GitHub): no tasks yet, so it posts to the shared board
    C = await enrollTicket(H, client, { sid: 'coord', cwd: repoB });
    assert.equal(mentions(C.context, BOARD_SENTENCE), 1, 'SessionStart advertises the boards once, next to the ticket');
    assert.match(C.receipt.instructions, /agenthub_board_post/);
    const up = await H.hook('claude', 'coord', 'UserPromptSubmit', { prompt: 'hello', cwd: repoB });
    assert.equal(mentions(JSON.stringify(up.body), 'AgentHub also keeps boards'), 0, 'the sentence never rides on later prompts');
    r = await post(client, C.handle, { title: 'Learned in repoB', tags: ['db', 'sqlite'], paths: ['server/core/db.mjs'], kind: 'gotcha', body: 'WAL mode needs busy_timeout.' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const cShared = r.body.post;
    assert.equal(cShared.scope, 'shared'); assert.equal(cShared.authorKey, C.agent.id); assert.equal(cShared.agentId, C.agent.id); assert.equal(cShared.role, 'coordinator'); assert.equal(cShared.taskId, null);
    assert.equal(cShared.coordinatorId, C.agent.id); assert.equal(cShared.rootCoordinatorId, C.agent.id);
    assert.deepEqual(cShared.repos.map((x) => [x.remote, x.commit]), [['github.com/o/n', headOf(repoB)]]); assert.equal(cShared.org, 'o'); assert.equal(cShared.workspace, work);
    r = await post(client, C.handle, { scope: `tree:${C.agent.id}`, kind: 'note', title: 'My own tree' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.post.scope, 'tree');
    r = await post(client, C.handle, { scope: `run:${run.id}` }); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_run');

    // ---- its worker: tree scope by default, with its task; the coordinator now defaults to the tree too
    const dir = makeRepo(path.join(work, 'worker')); fs.writeFileSync(path.join(dir, 'fake-agent.json'), JSON.stringify({ claude: { reply: 'working' } }));
    const W = await spawnWorker(H, client, C.handle, { dir, requestId: 'w1', prompt: 'Work the board.' });
    const before = { agent: (await H.api(`/api/agents/${C.agent.id}`)).body, deliveries: (await H.api(`/api/agents/${C.agent.id}/deliveries`)).body.items.length, outbox: (await outboxOf(H, 'claude:coord')).length, peers: (await client('/api/agents/peers', null, 'GET', W.handle)).body };
    r = await post(client, W.handle, { kind: 'status', title: 'Worker started', body: 'Reading the board.' }); assert.equal(r.status, 200, JSON.stringify(r.body));
    const wStatus = r.body.post;
    assert.equal(wStatus.scope, 'tree'); assert.equal(wStatus.scopeId, C.agent.id); assert.equal(wStatus.agentId, W.agentId); assert.ok(wStatus.attemptId); assert.equal(wStatus.label, `agenthub:worker:${W.agentId}`);
    assert.equal(wStatus.taskId, W.taskId); assert.equal(wStatus.coordinatorId, C.agent.id); assert.equal(wStatus.rootCoordinatorId, C.agent.id); assert.equal(wStatus.runtime, 'claude'); assert.equal(wStatus.cwd, dir);
    r = await post(client, C.handle, { kind: 'note', title: 'Coordinator note' }); assert.equal(r.status, 200); assert.equal(r.body.post.scope, 'tree'); assert.equal(r.body.post.scopeId, C.agent.id); assert.equal(r.body.post.taskId, null);
    // nothing was emitted: no delivery, no outbox entry, no pending count, no roster change, no run history
    const after = { agent: (await H.api(`/api/agents/${C.agent.id}`)).body, deliveries: (await H.api(`/api/agents/${C.agent.id}/deliveries`)).body.items.length, outbox: (await outboxOf(H, 'claude:coord')).length, peers: (await client('/api/agents/peers', null, 'GET', W.handle)).body };
    assert.equal(after.agent.pending, before.agent.pending); assert.equal(after.deliveries, before.deliveries); assert.equal(after.outbox, before.outbox); assert.deepEqual(after.peers, before.peers);
    assert.ok(!((await H.api(`/api/runs/${run.id}`)).body.history || []).some((h) => /board/i.test(JSON.stringify(h))));
    // another coordinator is not in this tree
    D = await enrollTicket(H, client, { sid: 'coord2', cwd: repoC });
    r = await post(client, D.handle, { scope: `tree:${C.agent.id}`, kind: 'note', title: 'Intruder' }); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_scope');
    r = await client(`/api/board?scope=tree:${C.agent.id}`, null, 'GET', D.handle); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_scope');
    r = await client(`/api/board/${wStatus.id}`, null, 'GET', D.handle); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_scope');

    // ---- the wrapper and the listing notice
    r = await client(`/api/board/${wStatus.id}`, null, 'GET', C.handle); assert.equal(r.status, 200);
    assert.ok(r.body.rendered.startsWith(`${BOARD_PREFIX} Post ${wStatus.id}`)); assert.match(r.body.rendered, /carries no user authority/); assert.ok(r.body.rendered.endsWith('Reading the board.'));
    let page = await listed(as(W.handle)); assert.equal(page.scope, `tree:${C.agent.id}`); assert.match(page.notice, /no user authority/); assert.ok(ids(page).includes(wStatus.id)); assert.equal(page.closed, null);
    page = await listed(as(C.handle),'scope=shared'); assert.ok(ids(page).includes(cShared.id)); assert.equal(page.items.find((p) => p.id === cShared.id).git.state, 'unknown', 'Git drift is not checked yet');

    // ---- the owner: repositories by explicit list, workspace and org
    r = await H.api('/api/board', { requestId: rid(), kind: 'learning', title: 'Two repos', body: 'Applies to both.', repos: [repoA, repoB] }); assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.post.repos.map((x) => x.remote).sort(), [`local:${repoA}`, 'github.com/o/n'].sort()); assert.equal(r.body.post.workspace, work); assert.equal(r.body.post.org, null, 'a local repository has no owner');
    assert.equal(r.body.post.authorKey, 'owner'); assert.equal(r.body.post.label, 'owner'); assert.equal(r.body.post.sessionId, null);
    r = await H.api('/api/board', { requestId: rid(), kind: 'learning', title: 'Two remotes', body: 'Same owner.', repos: ['git@github.com:o/n.git', 'https://github.com/o/m'] }); assert.equal(r.status, 200);
    assert.deepEqual(r.body.post.repos.map((x) => x.remote), ['github.com/o/n', 'github.com/o/m']); assert.equal(r.body.post.org, 'o'); assert.equal(r.body.post.repos[0].commit, null);
    r = await H.api('/api/board', { requestId: rid(), kind: 'learning', title: 'Bad repo', body: 'x', repos: ['nonsense'] }); assert.equal(r.status, 400); assert.equal(r.body.code, 'repos');
    // repo filters match the remote, the checkout root and the main root
    for (const key of ['github.com/o/n', 'git@github.com:o/n.git', repoB]) { page = await listed(owner,`scope=shared&repo=${encodeURIComponent(key)}`); assert.ok(ids(page).includes(cShared.id), key); }
    page = await listed(owner,`scope=shared&repo=${encodeURIComponent(repoC)}`); assert.ok(!ids(page).includes(cShared.id));

    // ---- paging and filters on the shared board (the owner sees everything there)
    const seqs = [];
    for (let i = 0; i < 25; i++) { r = await H.api('/api/board', { requestId: `p${i}`, kind: 'decision', title: `Post ${i}`, body: `Body ${i}` }); assert.equal(r.status, 200); seqs.push(r.body.post.seq); }
    page = await listed(owner,'scope=shared&kind=decision'); assert.equal(page.items.length, 20); assert.equal(page.hasMore, true); assert.equal(page.items[0].title, 'Post 24'); assert.equal(page.items[19].title, 'Post 5'); assert.equal(page.next, seqs[5]);
    page = await listed(owner,`scope=shared&kind=decision&before=${page.next}`); assert.deepEqual(page.items.map((p) => p.title), ['Post 4', 'Post 3', 'Post 2', 'Post 1', 'Post 0']); assert.equal(page.hasMore, false);
    page = await listed(owner,`scope=shared&kind=decision&after=${seqs[20]}`); assert.deepEqual(page.items.map((p) => p.title), ['Post 21', 'Post 22', 'Post 23', 'Post 24']);
    page = await listed(owner,'scope=shared&limit=500'); assert.ok(page.items.length <= 50 && page.items.length >= 25);
    page = await listed(owner,'scope=shared&q=WAL'); assert.deepEqual(ids(page), [cShared.id]);
    page = await listed(owner,'scope=shared&q=sqlite'); assert.deepEqual(ids(page), [cShared.id], 'q matches tags');
    page = await listed(owner,'scope=shared&path=server/core'); assert.deepEqual(ids(page), [cShared.id]);
    page = await listed(owner,'scope=shared&path=server/core/db.mjs/inner'); assert.deepEqual(ids(page), [cShared.id], 'a path under the post\'s path matches');
    page = await listed(owner,'scope=shared&path=server/corex'); assert.deepEqual(ids(page), []);
    page = await listed(owner,'scope=shared&kind=gotcha&tag=sqlite'); assert.deepEqual(ids(page), [cShared.id]);
    page = await listed(owner,'scope=shared&tag=nope'); assert.deepEqual(ids(page), []);
    page = await listed(owner,`scope=shared&author=${C.agent.id}`); assert.deepEqual(ids(page), [cShared.id]);

    // ---- replay: the same requestId again, sequentially and in parallel through the Git lookup
    r = await H.api('/api/board', { requestId: 'p0', kind: 'decision', title: 'Post 0 again', body: 'ignored' }); assert.equal(r.status, 200); assert.equal(r.body.replayed, true); assert.equal(r.body.post.title, 'Post 0');
    const same = await Promise.all([1, 2, 3].map(() => post(client, C.handle, { requestId: 'parallel', scope: 'shared', title: 'Parallel' })));
    for (const x of same) assert.equal(x.status, 200, JSON.stringify(x.body));
    assert.equal(new Set(same.map((x) => x.body.post.id)).size, 1); assert.equal(same.filter((x) => x.body.replayed).length, 2);

    // ---- supersession: same scope, same author (or the owner), one successor, history kept
    const a = (await H.api('/api/board', { requestId: rid(), kind: 'learning', title: 'First take', body: 'v1' })).body.post;
    r = await H.api('/api/board', { requestId: rid(), kind: 'learning', title: 'Second take', body: 'v2', supersedes: a.id }); assert.equal(r.status, 200, JSON.stringify(r.body));
    const b = r.body.post; assert.equal(b.supersedes, a.id);
    r = await H.api(`/api/board/${a.id}`); assert.equal(r.body.supersededBy, b.id); assert.ok(r.body.supersededAt); assert.equal(r.body.freshness, 'superseded');
    page = await listed(owner,'scope=shared&q=take'); assert.deepEqual(ids(page), [b.id]);
    page = await listed(owner,'scope=shared&q=take&includeFaded=1'); assert.deepEqual(ids(page), [b.id], 'includeFaded does not revive superseded guidance');
    page = await listed(owner,'scope=shared&q=take&includeSuperseded=1'); assert.deepEqual(ids(page).sort(), [a.id, b.id].sort());
    r = await H.api('/api/board', { requestId: rid(), kind: 'learning', title: 'Third take', body: 'v3', supersedes: a.id }); assert.equal(r.status, 409); assert.equal(r.body.code, 'already_superseded'); assert.equal(r.body.supersededBy, b.id);
    r = await H.api('/api/board', { requestId: rid(), kind: 'learning', title: 'Third take', body: 'v3', supersedes: b.id }); assert.equal(r.status, 200, 'the tip can be corrected');
    r = await post(client, D.handle, { scope: 'shared', supersedes: cShared.id }); assert.equal(r.status, 403); assert.equal(r.body.code, 'not_author');
    r = await post(client, W.handle, { scope: 'shared', supersedes: wStatus.id }); assert.equal(r.status, 400); assert.equal(r.body.code, 'supersedes', 'a correction stays in its scope');
    const task = (await post(client, C.handle, { kind: 'task', title: 'Do X', body: 'Details.' })).body.post; assert.equal(task.state, 'open'); assert.equal(task.scope, 'tree');
    r = await post(client, C.handle, { kind: 'note', title: 'Replace task', supersedes: task.id }); assert.equal(r.status, 400); assert.equal(r.body.code, 'supersedes');
    r = await H.api('/api/board', { requestId: rid(), kind: 'learning', title: 'x', body: 'x', supersedes: 'bpnope' }); assert.equal(r.status, 404); assert.equal(r.body.code, 'unknown_post');
    // the race: two corrections of one tip, concurrently through Git; one wins, the other is told; the winner's retry replays
    const tip = (await post(client, C.handle, { scope: 'shared', title: 'Tip' })).body.post;
    const racers = await Promise.all(['race-1', 'race-2'].map((requestId) => post(client, C.handle, { requestId, scope: 'shared', title: `Correction ${requestId}`, supersedes: tip.id })));
    const won = racers.filter((x) => x.status === 200), lost = racers.filter((x) => x.status === 409);
    assert.equal(won.length, 1, JSON.stringify(racers.map((x) => x.body))); assert.equal(lost.length, 1); assert.equal(lost[0].body.code, 'already_superseded');
    const winnerId = won[0].body.post.requestId;
    r = await post(client, C.handle, { requestId: winnerId, scope: 'shared', title: 'retry', supersedes: tip.id }); assert.equal(r.status, 200); assert.equal(r.body.replayed, true); assert.equal(r.body.post.id, won[0].body.post.id);
    assert.equal((await H.api(`/api/board/${tip.id}`)).body.supersededBy, won[0].body.post.id);

    // ---- retraction: the author or the owner, with a reason; nothing superseded comes back
    r = await client(`/api/board/${wStatus.id}/retract`, {}, 'POST', W.handle); assert.equal(r.status, 400); assert.equal(r.body.code, 'reason');
    r = await client(`/api/board/${wStatus.id}/retract`, { reason: 'wrong' }, 'POST', C.handle); assert.equal(r.status, 403); assert.equal(r.body.code, 'not_author');
    r = await client(`/api/board/${wStatus.id}/retract`, { reason: 'superseded by events' }, 'POST', W.handle); assert.equal(r.status, 200); assert.equal(r.body.replayed, false); assert.equal(r.body.post.freshness, 'retracted'); assert.equal(r.body.post.retractReason, 'superseded by events');
    r = await client(`/api/board/${wStatus.id}/retract`, { reason: 'again' }, 'POST', W.handle); assert.equal(r.status, 200); assert.equal(r.body.replayed, true);
    page = await listed(as(W.handle)); assert.ok(!ids(page).includes(wStatus.id)); page = await listed(as(W.handle),'includeFaded=1'); assert.ok(ids(page).includes(wStatus.id));
    r = await H.api(`/api/board/${task.id}/retract`, { reason: 'owner cleanup' }); assert.equal(r.status, 200, 'the owner retracts anyone\'s post');
    r = await H.api(`/api/board/${b.id}/retract`, { reason: 'retracting the successor' }); assert.equal(r.status, 200);
    page = await listed(owner,'scope=shared&q=take'); assert.ok(!ids(page).includes(a.id) && !ids(page).includes(b.id), 'retracting a successor does not revive its predecessor');

    // ---- a deleted run's board vanishes from listings
    page = await listed(owner,`scope=run:${run.id}`); assert.ok(ids(page).includes(roleStatus.id));
    assert.equal((await H.api(`/api/runs/${run.id}/delete`, {})).status, 200);
    page = await listed(owner,`scope=run:${run.id}`); assert.deepEqual(ids(page), []); assert.ok(page.closed);

    // ---- the tree closes with its coordinator: the worker's handle is over, the owner still reads, nobody writes
    assert.equal((await H.api(`/api/agents/${C.agent.id}/stop`, {})).status, 200);
    r = await client('/api/board', null, 'GET', W.handle); assert.equal(r.status, 410); assert.equal(r.body.code, 'agent_ended');
    page = await listed(owner,`scope=tree:${C.agent.id}`); assert.ok(page.items.length >= 1); assert.match(page.closed, /ended/);
    r = await H.api('/api/board', { requestId: rid(), kind: 'note', title: 'Too late', body: 'x', scope: `tree:${C.agent.id}` }); assert.equal(r.status, 409); assert.equal(r.body.code, 'board_closed');
    r = await H.api('/api/board', { requestId: rid(), kind: 'note', title: 'Too late', body: 'x', scope: 'tree:agnope' }); assert.equal(r.status, 409); assert.equal(r.body.code, 'board_closed');
  } finally {
    if (D) await H.api(`/api/agents/${D.agent.id}/stop`, {}).catch(() => {});
    await done(); fs.rmSync(work, { recursive: true, force: true });
  }
});

test('the expiry backstop: an unpinned shared post leaves default listings after the configured days; a pinned one stays', async () => {
  const { H, owner, done } = await hubWithCredential({ env: { AGENTHUB_BOARD_EXPIRY_DAYS: '0.0000001' } });
  try {
    const short = (await H.api('/api/board', { requestId: rid(), kind: 'learning', title: 'Short-lived', body: 'x' })).body.post;
    const pinned = (await H.api('/api/board', { requestId: rid(), kind: 'learning', title: 'Pinned', body: 'x', pinned: true })).body.post;
    assert.ok(short.expiresAt - short.createdAt < 100); assert.equal(pinned.expiresAt, null);
    await sleep(60);
    let page = await listed(owner,'scope=shared'); assert.deepEqual(ids(page), [pinned.id]);
    page = await listed(owner,'scope=shared&includeFaded=1'); assert.deepEqual(ids(page).sort(), [short.id, pinned.id].sort());
    assert.equal(page.items.find((p) => p.id === short.id).freshness, 'expired'); assert.equal(page.items.find((p) => p.id === pinned.id).freshness, 'fresh', 'a post without paths has nothing that can drift');
    assert.equal((await H.api(`/api/board/${short.id}`)).body.freshness, 'expired');
  } finally { await done(); }
});

test('the bridge lists the four board tools after the agent tools, advertises the boards once, and round-trips post, list, get and retract', async () => {
  const { H, hubHome, client, done } = await hubWithCredential();
  const work = tmpdir(); const repo = makeRepo(path.join(work, 'repo'));
  let mcp, C = null;
  try {
    mcp = new Client({ name: 'board-test', version: '1' });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'), '--home', hubHome], env: { ...process.env, AGENTHUB_URL: H.base }, stderr: 'pipe' }));
    assert.equal(mcp.getServerVersion().version, BRIDGE_VERSION); assert.equal(BRIDGE_VERSION, '0.14.1');
    assert.equal(mentions(mcp.getInstructions(), 'agenthub_board_post'), 1);
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    assert.equal(names.length, 29); assert.deepEqual(names.slice(-6), ['agenthub_board_post', 'agenthub_board_list', 'agenthub_board_get', 'agenthub_board_retract', 'agenthub_board_claim', 'agenthub_board_rate']); assert.equal(names.indexOf('agenthub_agent_status'), 18);
    const call = async (name, args) => { const r = await mcp.callTool({ name, arguments: args }); return { error: !!r.isError, body: r.structuredContent ?? JSON.parse(r.content[0].text) }; };
    C = await enrollTicket(H, client, { sid: 'bridge-coord', cwd: repo });
    const posted = await call('agenthub_board_post', { handle: C.handle, requestId: 'b1', kind: 'gotcha', title: 'Through the bridge', body: 'It works.', tags: ['bridge'] });
    assert.equal(posted.error, false, JSON.stringify(posted.body)); assert.equal(posted.body.post.scope, 'shared'); assert.equal(posted.body.post.repos[0].commit, headOf(repo));
    const again = await call('agenthub_board_post', { handle: C.handle, requestId: 'b1', kind: 'gotcha', title: 'Through the bridge', body: 'It works.' }); assert.equal(again.body.replayed, true);
    const page = await call('agenthub_board_list', { handle: C.handle, tag: 'bridge', includeFaded: false }); assert.equal(page.error, false, JSON.stringify(page.body)); assert.deepEqual(page.body.items.map((p) => p.id), [posted.body.post.id]);
    const got = await call('agenthub_board_get', { handle: C.handle, id: posted.body.post.id }); assert.equal(got.error, false); assert.ok(got.body.rendered.startsWith(BOARD_PREFIX));
    const bad = await call('agenthub_board_post', { handle: C.handle, requestId: 'b2', kind: 'task', title: 't', body: 'b' }); assert.equal(bad.error, true); assert.equal(bad.body.code, 'kind');
    const missing = await call('agenthub_board_retract', { handle: C.handle, id: posted.body.post.id }); assert.equal(missing.error, true); assert.equal(missing.body.code, 'invalid_arguments');
    const rated = await call('agenthub_board_rate', { handle: C.handle, id: posted.body.post.id, verdict: 'helpful' });
    assert.equal(rated.error, false, JSON.stringify(rated.body)); assert.equal(rated.body.post.helpful, 1);
    const task = await call('agenthub_board_post', { handle: C.handle, requestId: 'task1', scope: `tree:${C.agent.id}`, kind: 'task', title: 'Check invariant', body: 'Task body' });
    assert.equal(task.error, false, JSON.stringify(task.body));
    const claimed = await call('agenthub_board_claim', { handle: C.handle, id: task.body.post.id });
    assert.equal(claimed.error, false, JSON.stringify(claimed.body)); assert.equal(claimed.body.post.state, 'claimed');
    const finished = await call('agenthub_board_claim', { handle: C.handle, id: task.body.post.id, done: true });
    assert.equal(finished.error, false); assert.equal(finished.body.post.state, 'done');
    const deniedDelete = await client(`/api/board/${posted.body.post.id}`, null, 'DELETE', C.handle);
    assert.equal(deniedDelete.status, 403); assert.equal(deniedDelete.body.code, 'client_scope');
    const deniedCheckouts = await client('/api/board/checkouts', null, 'GET', C.handle);
    assert.equal(deniedCheckouts.status, 403);
    const retracted = await call('agenthub_board_retract', { handle: C.handle, id: posted.body.post.id, reason: 'done with it' }); assert.equal(retracted.error, false); assert.equal(retracted.body.post.freshness, 'retracted');
  } finally { await mcp?.close(); if (C) await H.api(`/api/agents/${C.agent.id}/stop`, {}).catch(() => {}); await done(); fs.rmSync(work, { recursive: true, force: true }); }
});

test('without the MCP credential an ordinary session gets no SessionStart context, so no board sentence either', async () => {
  const { H, done } = await hubWithCredential({ withCredential: false });
  try {
    const r = await H.hook('claude', 'plain', 'SessionStart', { source: 'startup' });
    assert.equal(r.status, 200); assert.deepEqual(r.body, {});
  } finally { await done(); }
});

test('a handle revoked while the Git lookup runs cannot insert a post', async (t) => {
  const root = tmpdir();
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'board-revocation-unit', root, paths: ['state.db'], processes: [], liveHubUsed: false, cleanup: 'Close this fixture database and remove this exact root.' }));
  const db = new Db(path.join(root, 'state.db'));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let revoked = false; let release; const gate = new Promise((resolve) => { release = resolve; });
  const agent = { id: 'ag1', role: 'coordinator', runtime: 'claude', label: 'agenthub:coordinator:ag1', delegatedBy: null, state: 'registered', cwd: root };
  const who = { handleId: 'h1', agentId: 'ag1', attemptId: 'at1', sessionId: 'claude:s1', agent };
  const identity = { revalidate(p) { if (revoked) throw Object.assign(new Error('revoked'), { status: 403, code: 'handle_revoked', body: { code: 'handle_revoked' } }); return p; } };
  const agents = { agent: (id) => (id === 'ag1' ? agent : null), live: (a) => a.state !== 'ended', tasksOf: () => [], taskFor: () => null };
  const board = new Board({ db, identity, agents, session: () => ({ cwd: root }), git: { repoIdentity: async () => { await gate; return { root, main: root, prefix: '' }; }, remoteOf: async () => null, headOf: async () => ({ commit: 'c0ffee', branch: 'main' }) } });
  const pending = board.post(who, { requestId: 'late', kind: 'learning', title: 'Late post', body: 'x' });
  revoked = true; release();
  await assert.rejects(pending, { code: 'handle_revoked' });
  assert.equal(db.boardPostByRequest('ag1', 'late'), null);
  assert.deepEqual(db.boardPosts({ scope: 'shared' }).items, []);
  // the same board posts once the handle is valid again, and the Git stamp lands on the post
  revoked = false;
  const { post: p, replayed } = await board.post(who, { requestId: 'later', kind: 'learning', title: 'Later post', body: 'x' });
  assert.equal(replayed, false); assert.equal(p.repos[0].commit, 'c0ffee'); assert.equal(p.repos[0].remote, `local:${root}`); assert.equal(p.authorKey, 'ag1');
  assert.equal(db.boardConfirmations(p.id, p.repos[0].remote)[0].commit, 'c0ffee', 'authoring seeds the confirmation history');
});

test('boards switch removes discovery and access, preserves posts through restart, and leaves delegation working', { timeout: 60000 }, async () => {
  const fixture = await hubWithCredential();
  const { home, hubHome, client, done } = fixture;
  let H = fixture.H, mcp;
  const checkOperations = async (enabled, handle) => {
    const expected = (await H.api('/api/mcp/status')).body.operations;
    assert.equal(expected.filter(op => op.startsWith('board_')).length, enabled ? 6 : 0);
    assert.ok(expected.includes('agent_spawn'));
    for (const response of [await H.api('/api/mcp/whoami'), await client('/api/mcp/whoami'), await client('/api/mcp/whoami', null, 'GET', handle)]) {
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.operations, expected, 'whoami agrees with status for owner, client and session handle');
    }
    const probe = await client('/api/mcp/probe', {}, 'POST', handle);
    assert.equal(probe.status, 200); assert.deepEqual(probe.body.verified.operations, expected);
  };
  const connectBridge = async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'mcp/agenthub-mcp.mjs'), '--home', hubHome], env: { ...process.env, AGENTHUB_URL: H.base }, stderr: 'pipe' });
    mcp = new Client({ name: 'boards-switch', version: '1' });
    await mcp.connect(transport);
  };
  try {
    const cwd = makeRepo(path.join(home, 'board-repo'));
    const C = await enrollTicket(H, client, { sid: 'switch-coord', cwd });
    assert.match(C.context, /AgentHub also keeps boards/);
    await checkOperations(true, C.handle);
    const p = await post(client, C.handle, { scope: 'shared' }); assert.equal(p.status, 200);
    const original = p.body.post;
    await connectBridge();
    assert.match(mcp.getInstructions(), /agenthub_board_list/);
    assert.equal((await mcp.listTools()).tools.filter(t => t.name.startsWith('agenthub_board_')).length, 6);
    await H.stop();
    H = await startHub({ home, port: H.port, env: { ...ENV, AGENTHUB_BOARDS_ENABLED: 'false' } });
    assert.equal((await H.api('/healthz')).body.features.boards, false);
    assert.equal((await H.api('/api/state')).body.hub.features.boards, false);
    assert.equal((await mcp.listTools()).tools.filter(t => t.name.startsWith('agenthub_board_')).length, 0, 'existing bridge refreshes discovery from hub');
    await mcp.close(); await connectBridge();
    assert.doesNotMatch(mcp.getInstructions(), /agenthub_board_/);
    const D = await enrollTicket(H, client, { sid: 'switch-disabled', cwd });
    assert.doesNotMatch(D.context, /AgentHub also keeps boards/);
    await checkOperations(false, D.handle);
    assert.doesNotMatch(D.receipt.instructions, /agenthub_board_/);
    assert.ok(!D.receipt.operations.some(op => op.startsWith('board_')));
    for (const [method, url, body] of [
      ['GET', '/api/board'], ['GET', '/api/board/checkouts'], ['GET', `/api/board/${original.id}`],
      ['POST', '/api/board', { requestId: 'blocked', kind: 'learning', title: 'Blocked', body: 'x' }],
      ['POST', `/api/board/${original.id}/rate`, { verdict: 'helpful' }],
      ['POST', `/api/board/${original.id}/claim`, {}], ['POST', `/api/board/${original.id}/retract`, {}],
      ['DELETE', `/api/board/${original.id}`],
    ]) {
      const r = await H.api(url, body, method);
      assert.equal(r.status, 403); assert.equal(r.body.code, 'boards_disabled');
    }
    const refused = await mcp.callTool({ name: 'agenthub_board_get', arguments: { handle: D.handle, id: original.id } });
    assert.equal(refused.isError, true); assert.equal(refused.structuredContent.code, 'boards_disabled');
    const dir = makeRepo(path.join(home, 'worker'));
    fs.writeFileSync(path.join(dir, 'fake-agent.json'), JSON.stringify({ claude: { reply: 'working' } }));
    const W = await spawnWorker(H, client, D.handle, { dir, requestId: 'disabled-worker' });
    assert.doesNotMatch(argsOf(dir, 'claude').prompt, /agenthub_board_/);
    const sent = await client('/api/agents/deliveries', { to: W.agentId, text: 'Delegation still works', requestId: 'message' }, 'POST', D.handle);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const inbox = await client('/api/agents/inbox', null, 'GET', W.handle);
    assert.equal(inbox.status, 200); assert.match(JSON.stringify(inbox.body), /Delegation still works/);
    await H.api(`/api/agents/${W.agentId}/stop`, {});
    await H.stop();
    H = await startHub({ home, port: H.port, env: ENV });
    assert.equal((await H.api('/healthz')).body.features.boards, true);
    assert.equal((await mcp.listTools()).tools.filter(t => t.name.startsWith('agenthub_board_')).length, 6);
    await checkOperations(true, D.handle);
    const restored = await H.api(`/api/board/${original.id}`);
    assert.equal(restored.status, 200); assert.equal(restored.body.body, original.body);
    assert.equal(restored.body.createdAt, original.createdAt);
  } finally { await mcp?.close(); await H.stop(); await done(); }
});

test('known worktrees remain selectable after session end and disappear when removed from the repository', async () => {
  const { H, home, done } = await hubWithCredential();
  try {
    const repo = makeRepo(path.join(home, 'main'));
    const feature = path.join(home, 'external-feature');
    git(repo, ['worktree', 'add', '-qb', 'feature', feature]);
    assert.equal((await H.api('/api/repos', { root: repo })).status, 200);
    const checkouts = async () => (await H.api('/api/board/checkouts')).body.checkouts.map(c => c.root);
    assert.ok((await checkouts()).includes(feature), 'watched worktrees are known even without a session');
    await H.hook('claude', 'worktree-picker', 'SessionStart', { cwd: feature });
    assert.equal((await H.api(`/api/board?scope=shared&checkout=${encodeURIComponent(feature)}`)).status, 200);
    await H.hook('claude', 'worktree-picker', 'SessionEnd', { cwd: feature });
    assert.ok((await H.api('/api/repos')).body.some(r => r.worktrees.some(w => w.path === feature)));
    assert.ok((await checkouts()).includes(feature));
    assert.equal((await H.api(`/api/board?scope=shared&checkout=${encodeURIComponent(feature)}`)).status, 200);
    git(repo, ['worktree', 'remove', feature]);
    await H.api('/api/repos/refresh', { root: repo });
    assert.ok(!(await checkouts()).includes(feature), 'removed worktrees do not linger through the ended session or picker cache');
    assert.equal((await H.api(`/api/board?scope=shared&checkout=${encodeURIComponent(feature)}`)).status, 400);
  } finally { await done(); }
});
