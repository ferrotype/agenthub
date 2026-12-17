// Session comparisons against a disposable database: the store, the report's windows and usage, and proof that
// comparing reads only. The comparison module gets a stand-in hub that throws on any member other than the
// database, the session and run lists and the usage reader's read methods, and every table but the comparison
// tables is compared row for row before and after each operation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../server/core/db.mjs';
import { Usage } from '../../server/core/usage.mjs';
import { SessionComparisons, MAX_SESSIONS } from '../../server/core/session-comparisons.mjs';

const T = 1_765_000_000_000;
const OWN = new Set(['session_comparisons', 'session_comparison_members']);
const TASK = 'Build the parser for the config files';

function home(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-comparisons-'));
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({
    task: 'session-comparisons-store', root, paths: ['state.db', 'inventory.json'], processes: [],
    sessions: ['claude:alpha', 'claude:beta', 'codex:gamma', 'codex:delta', 'claude:other'], runs: ['observed-run'], worktrees: [],
    liveHubUsed: false, cleanup: 'Close the fixture database and remove this exact root.',
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'state.db');
}

/** Four sessions as the hub records them: two Claude, two Codex; idle, ended, still working, and forgotten. */
function seed(db) {
  const live = {
    'claude:alpha': { id: 'claude:alpha', agent: 'claude', sessionId: 'alpha-0001', name: 'Alpha', project: 'app', cwd: '/w/app', branch: 'a', mainRoot: '/w/app', status: 'idle', lastEventAt: T + 9000, model: 'claude-opus-5-5', runId: 'observed-run' },
    'claude:beta': { id: 'claude:beta', agent: 'claude', sessionId: 'beta-0002', name: null, project: 'app', cwd: '/w/app-b', branch: 'b', mainRoot: '/w/app', status: 'ended', endedAt: T + 8000, lastEventAt: T + 8000 },
    'codex:gamma': { id: 'codex:gamma', agent: 'codex', sessionId: 'gamma-0003', name: 'Gamma', project: 'app', cwd: '/w/app-c', mainRoot: '/w/app', status: 'working', lastEventAt: T + 7000, model: 'gpt-6.2-sol' },
    'claude:other': { id: 'claude:other', agent: 'claude', sessionId: 'other', name: 'Other', status: 'idle', lastEventAt: T },
  };
  const ins = (table, row) => db.db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
  for (const s of Object.values(live)) ins('sessions', { id: s.id, agent: s.agent, session_id: s.sessionId, cwd: s.cwd || null, status: s.status, created_at: T, last_event_at: s.lastEventAt, data: JSON.stringify(s) });
  ins('sessions', { id: 'codex:delta', agent: 'codex', session_id: 'delta-0004', status: 'idle', created_at: T, last_event_at: T + 6000, forgotten_at: T + 20000, data: JSON.stringify({ id: 'codex:delta', agent: 'codex', sessionId: 'delta-0004', name: 'Delta', project: 'app', mainRoot: '/w/app', status: 'idle', lastEventAt: T + 6000 }) });
  ins('runs', { id: 'observed-run', flow_id: 'observed', status: 'running', created_at: T, flow_snapshot: '{"id":"observed","roles":{},"steps":[]}', data: '{}' });
  ins('run_sessions', { run_id: 'observed-run', role: 'worker', session_id: 'claude:alpha', bound_at: T });
  let id = 0;
  const msg = (sid, dt, kind, text) => { id += 1; ins('messages', { id, session_id: sid, ts: T + dt, kind, text, text_chars: text.length, source: 'hook' }); return id; };
  const ids = {};
  ids.alphaSetup = msg('claude:alpha', 100, 'user', 'Read the repository first');
  ids.alphaSetupReply = msg('claude:alpha', 300, 'assistant', 'Read it.');
  ids.alphaStart = msg('claude:alpha', 1000, 'user', `  ${TASK}\n`); // same prompt, other whitespace
  msg('claude:alpha', 1500, 'tool', 'Edit: parser.ts');
  msg('claude:alpha', 2500, 'tool', 'Bash: npm test');
  ids.alphaHandoff = msg('claude:alpha', 5000, 'assistant', 'The parser is done.\n\n- `parse()` handles comments\n- tests pass');
  ids.alphaLater = msg('claude:alpha', 6000, 'user', 'Now also add YAML');
  ids.alphaLaterReply = msg('claude:alpha', 7000, 'assistant', 'YAML added.');
  ids.betaStart = msg('claude:beta', 1200, 'user', TASK);
  ids.betaHandoff = msg('claude:beta', 4200, 'assistant', 'Parser written; one test is skipped.');
  ids.gammaStart = msg('codex:gamma', 1100, 'user', TASK.toUpperCase());
  msg('codex:gamma', 1600, 'tool', 'shell: rg parser');
  ids.deltaStart = msg('codex:delta', 1300, 'user', TASK);
  ids.deltaHandoff = msg('codex:delta', 9000, 'assistant', 'Done (delta).');
  ids.otherPrompt = msg('claude:other', 50, 'user', TASK);
  // Usage rows as the reader stores them (cost already priced).
  const use = (sid, key, dt, cost, source) => ins('usage_events', { session_id: sid, event_key: key, ts: dt == null ? null : T + dt, model: 'm', data: JSON.stringify({ key, ts: dt == null ? null : T + dt, model: 'm', input: 1000, cacheRead: 200, cacheWrite: 100, output: 500, reasoning: 0, cost, source }) });
  use('claude:alpha', 'a0', 200, 0.01, 'claude transcript'); // setup
  use('claude:alpha', 'a1', 2000, 0.02, 'claude transcript');
  use('claude:alpha', 'a2', 4000, 0.03, 'claude transcript');
  use('claude:alpha', 'a3', 6500, 0.05, 'claude transcript'); // after the handoff
  ins('usage_cursors', { session_id: 'claude:alpha', file: '/fixture/alpha.jsonl', data: JSON.stringify({ pos: 10, size: 10, updatedAt: T + 9500 }) });
  use('claude:beta', 'b1', 2000, 0.04, 'claude transcript');
  use('claude:beta', 'b2', null, 0.04, 'claude transcript'); // no time: cannot be placed
  ins('usage_cursors', { session_id: 'claude:beta', file: '/fixture/beta.jsonl', data: JSON.stringify({ pos: 10, size: 10, updatedAt: T + 9500 }) });
  use('codex:gamma', 'g1', 3000, null, 'codex transcript'); // unpriced model
  return { live, ids };
}

/** The hub as the comparison module sees it: reads only. Anything else it touches fails the test. */
function strictHub(db, live) {
  const runs = { 'observed-run': { id: 'observed-run', flowId: 'observed', status: 'running', bindings: { worker: 'claude:alpha' }, flow: { roles: {} } } };
  const plain = { db, sessions: live, runs };
  const usage = new Usage(plain);
  const touched = [];
  const only = (name, target, allowed) => new Proxy(target, {
    get(t, k) {
      if (typeof k === 'symbol' || k === 'then') return t[k];
      if (!allowed.has(k)) { touched.push(`${name}.${String(k)}`); throw new Error(`comparing touched ${name}.${String(k)}`); }
      const v = t[k];
      return typeof v === 'function' ? v.bind(t) : v;
    },
    set(_, k) { touched.push(`${name}.${String(k)}=`); throw new Error(`comparing wrote ${name}.${String(k)}`); },
  });
  const frozenSessions = new Proxy(live, { set(_, k) { touched.push(`sessions.${String(k)}=`); throw new Error('comparing changed a session'); } });
  const hub = only('hub', { db: only('db', db, new Set(['db', 'tx'])), sessions: frozenSessions, runs, usage: only('usage', usage, new Set(['rows', 'reconcile', 'session', 'totals'])) }, new Set(['db', 'sessions', 'runs', 'usage']));
  return { hub, touched };
}

function snapshot(db) {
  const out = {};
  for (const { name } of db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()) {
    if (OWN.has(name)) continue;
    out[name] = JSON.stringify(db.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all());
  }
  out.user_version = db.db.prepare('PRAGMA user_version').get().user_version;
  return out;
}

function setup(t) {
  const file = home(t);
  const db = new Db(file);
  t.after(() => db.close());
  const { live, ids } = seed(db);
  const sessionsBefore = JSON.stringify(live);
  const { hub, touched } = strictHub(db, live);
  const cmp = new SessionComparisons(hub);
  const before = snapshot(db);
  const unchanged = (what) => {
    assert.deepEqual(snapshot(db), before, `${what}: no table outside the comparison tables changed`);
    assert.equal(JSON.stringify(live), sessionsBefore, `${what}: no session object changed`);
    assert.deepEqual(touched, [], `${what}: only reads of the hub`);
  };
  return { file, db, live, ids, cmp, unchanged };
}

const FOUR = ['claude:alpha', 'claude:beta', 'codex:gamma', 'codex:delta'];

test('four sessions across Claude and Codex: selection by id, suggested starts, confirmed windows and direct usage', (t) => {
  const { cmp, ids, live, unchanged } = setup(t);
  const created = cmp.create({ sessionIds: FOUR });
  unchanged('create');
  assert.deepEqual(created.members.map((m) => m.sessionId), FOUR, 'kept in the order chosen');
  assert.equal(created.rev, 1);
  assert.match(created.title, /4 sessions/);
  assert.equal(created.commonPrompt.sessions, 4, 'whitespace and case do not hide the common prompt');
  const by = (r, sid) => r.members.find((m) => m.sessionId === sid);
  assert.equal(by(created, 'claude:alpha').start.state, 'suggested');
  assert.equal(by(created, 'claude:alpha').start.messageId, ids.alphaStart, 'the setup prompt before it is not the start');
  assert.equal(by(created, 'codex:gamma').start.messageId, ids.gammaStart);
  assert.equal(by(created, 'claude:alpha').handoff, null, 'no handoff is suggested before the start is confirmed');
  assert.ok(created.flags.some((f) => f.kind === 'unconfirmed'));

  // Identity: every state is accepted, and nothing about a session is changed by being compared.
  const alpha = by(created, 'claude:alpha').session;
  assert.equal(alpha.available, 'live'); assert.equal(alpha.run.id, 'observed-run'); assert.equal(alpha.runs, 1);
  assert.equal(by(created, 'claude:beta').session.status, 'ended');
  assert.equal(by(created, 'codex:gamma').session.status, 'working');
  assert.equal(by(created, 'codex:delta').session.available, 'forgotten');
  assert.equal(by(created, 'codex:delta').session.title, 'Delta');

  // Confirm the suggested starts in one revision, then each handoff.
  let r = cmp.update(created.id, { rev: 1, members: created.members.map((m) => ({ sessionId: m.sessionId, startMessageId: m.start.messageId })) });
  unchanged('confirm starts');
  assert.equal(r.rev, 2);
  assert.ok(r.members.every((m) => m.start.state === 'confirmed'));
  assert.equal(by(r, 'claude:alpha').handoff.state, 'suggested', 'the first reply after the start is suggested');
  assert.equal(by(r, 'claude:alpha').handoff.messageId, ids.alphaHandoff);
  assert.equal(by(r, 'claude:alpha').window.open, true, 'the window stays open until the handoff is confirmed');
  assert.equal(by(r, 'claude:alpha').usage.coverage, 'in-progress');
  assert.equal(by(r, 'codex:gamma').handoff, null, 'still working: no reply yet');
  assert.equal(by(r, 'claude:beta').handoff.state, 'suggested');
  assert.equal(by(r, 'claude:beta').window.endedWithoutHandoff, true, 'ended with no confirmed handoff: the open window runs to its end, not to now');
  assert.equal(by(r, 'claude:beta').window.wallMs, 6800);

  r = cmp.update(r.id, { rev: 2, members: [
    { sessionId: 'claude:alpha', handoffMessageId: ids.alphaHandoff },
    { sessionId: 'claude:beta', handoffMessageId: ids.betaHandoff },
    { sessionId: 'codex:delta', handoffMessageId: ids.deltaHandoff },
  ] });
  unchanged('confirm handoffs');
  const a = by(r, 'claude:alpha');
  assert.equal(a.window.state, 'confirmed');
  assert.equal(a.window.wallMs, 4000);
  assert.match(a.handoff.text, /parser is done/);
  assert.deepEqual(a.activity, { prompts: 1, replies: 1, toolCalls: 2, laterPrompts: 1 });
  assert.equal(a.usage.coverage, 'complete');
  assert.equal(a.usage.events, 2, 'only the requests inside the window');
  assert.equal(a.usage.input, 2000); assert.equal(a.usage.output, 1000); assert.equal(a.usage.total, 3600);
  assert.ok(Math.abs(a.usage.estimatedCost - 0.05) < 1e-9);
  assert.equal(a.usage.scope, 'direct-session');
  assert.equal(a.setup.events, 1, 'usage before the start is shown apart as setup');
  assert.ok(Math.abs(a.setup.estimatedCost - 0.01) < 1e-9);

  const b = by(r, 'claude:beta');
  assert.equal(b.window.wallMs, 3000);
  assert.equal(b.usage.coverage, 'partial', 'a record without a time cannot be placed');
  assert.ok(b.usage.notes.some((n) => /no time/.test(n)));

  const g = by(r, 'codex:gamma');
  assert.equal(g.window.open, true); assert.equal(g.window.state, 'in-progress');
  assert.equal(g.usage.coverage, 'in-progress');
  assert.equal(g.usage.estimatedCost, null, 'an unpriced record leaves no total, never zero');
  assert.ok(g.usage.notes.some((n) => /No price/.test(n)));

  const d = by(r, 'codex:delta');
  assert.equal(d.window.wallMs, 7700);
  assert.equal(d.usage.coverage, 'unavailable', 'a forgotten session keeps its archive but has no usage rows here');

  assert.ok(r.flags.some((f) => f.kind === 'workspace' || f.kind === 'run'));
  assert.ok(r.flags.some((f) => f.kind === 'run' && f.sessionId === 'claude:alpha'));
  assert.ok(r.flags.some((f) => f.kind === 'in-progress' && /3 of 4/.test(f.text)));

  // A rename shows the new title and keeps the one it was chosen under; the selection is the same session.
  live['claude:alpha'].name = 'Alpha renamed';
  const renamed = cmp.report(r.id);
  assert.equal(by(renamed, 'claude:alpha').session.title, 'Alpha renamed');
  assert.equal(by(renamed, 'claude:alpha').session.selectedTitle, 'Alpha');
  assert.equal(by(renamed, 'claude:alpha').session.renamed, true);
  live['claude:alpha'].name = 'Alpha';

  // Reading again and listing are reads too.
  for (let i = 0; i < 3; i++) cmp.report(r.id);
  const list = cmp.list();
  assert.equal(list.length, 1); assert.equal(list[0].starts, 4); assert.equal(list[0].handoffs, 3);
  unchanged('reports and list');
});

test('the comparison survives a reopen of the database with the same sessions, positions and markers', (t) => {
  const { file, db, cmp, ids } = setup(t);
  const c = cmp.create({ sessionIds: FOUR, title: '  Parser   bake-off ' });
  assert.equal(c.title, 'Parser bake-off');
  cmp.update(c.id, { rev: 1, members: [{ sessionId: 'claude:alpha', startMessageId: ids.alphaStart }] });
  cmp.update(c.id, { rev: 2, members: [{ sessionId: 'claude:alpha', handoffMessageId: ids.alphaHandoff }] });
  const before = cmp.report(c.id);
  db.close();
  const again = new Db(file);
  t.after(() => again.close());
  const live = { 'claude:alpha': { id: 'claude:alpha', agent: 'claude', sessionId: 'alpha-0001', name: 'Alpha (after restart)', status: 'idle' } };
  const reopened = new SessionComparisons({ db: again, sessions: live, runs: {}, usage: new Usage({ db: again, sessions: live, runs: {} }) });
  const after = reopened.report(c.id);
  assert.deepEqual(after.members.map((m) => [m.position, m.sessionId]), before.members.map((m) => [m.position, m.sessionId]));
  assert.equal(after.rev, 3);
  const a = after.members[0];
  assert.equal(a.start.messageId, ids.alphaStart); assert.equal(a.handoff.messageId, ids.alphaHandoff); assert.equal(a.window.wallMs, 4000);
  assert.equal(a.session.title, 'Alpha (after restart)'); assert.equal(a.session.selectedTitle, 'Alpha');
  // Sessions the restarted hub has not loaded are read from their stored rows, never substituted.
  assert.equal(after.members[1].sessionId, 'claude:beta'); assert.equal(after.members[1].session.available, 'stored');
});

test('revisions, markers and selection are validated; a stale revision is refused', (t) => {
  const { cmp, ids, unchanged } = setup(t);
  const bad = (fn, status, re) => assert.throws(fn, (e) => e.status === status && re.test(e.message));
  bad(() => cmp.create({ sessionIds: ['claude:alpha'] }), 400, /2–6/);
  bad(() => cmp.create({ sessionIds: Array.from({ length: MAX_SESSIONS + 1 }, (_, i) => `claude:s${i}`) }), 400, /2–6/);
  bad(() => cmp.create({ sessionIds: ['claude:alpha', 'claude:alpha'] }), 400, /once/);
  bad(() => cmp.create({ sessionIds: ['claude:alpha', 'claude:nobody'] }), 400, /Unknown session/);
  bad(() => cmp.create({ sessionIds: ['claude:alpha', '../etc'] }), 400, /session ids/);
  const c = cmp.create({ sessionIds: ['claude:alpha', 'claude:beta'] });
  bad(() => cmp.update(c.id, { members: [] }), 400, /rev/);
  bad(() => cmp.update(c.id, { rev: 1, members: [{ sessionId: 'claude:alpha', startMessageId: ids.betaStart }] }), 400, /prompt this session received/);
  bad(() => cmp.update(c.id, { rev: 1, members: [{ sessionId: 'claude:alpha', startMessageId: ids.alphaHandoff }] }), 400, /prompt/);
  bad(() => cmp.update(c.id, { rev: 1, members: [{ sessionId: 'claude:alpha', handoffMessageId: ids.alphaHandoff }] }), 400, /start .* before its handoff/);
  bad(() => cmp.update(c.id, { rev: 1, members: [{ sessionId: 'codex:gamma', startMessageId: ids.gammaStart }] }), 400, /not in this comparison/);
  bad(() => cmp.update(c.id, { rev: 1, title: '   ' }), 400, /empty/);
  let r = cmp.update(c.id, { rev: 1, members: [{ sessionId: 'claude:alpha', startMessageId: ids.alphaStart }] });
  bad(() => cmp.update(c.id, { rev: 1, title: 'From an old tab' }), 409, /changed since/);
  try { cmp.update(c.id, { rev: 1, title: 'x' }); } catch (e) { assert.equal(e.body.code, 'stale_revision'); assert.equal(e.body.rev, 2); }
  bad(() => cmp.update(c.id, { rev: 2, members: [{ sessionId: 'claude:alpha', handoffMessageId: ids.alphaSetupReply }] }), 400, /after the start/);
  r = cmp.update(c.id, { rev: 2, members: [{ sessionId: 'claude:alpha', handoffMessageId: ids.alphaLaterReply }] });
  assert.equal(r.members[0].handoff.messageId, ids.alphaLaterReply, 'a later reply can be chosen as the handoff');
  // A start moved past the handoff drops the handoff; one that still precedes it keeps it; clearing the start clears both.
  r = cmp.update(c.id, { rev: 3, members: [{ sessionId: 'claude:alpha', startMessageId: ids.alphaLater }] });
  assert.equal(r.members[0].handoff.state, 'confirmed', 'the handoff still follows the new start');
  r = cmp.update(c.id, { rev: 4, members: [{ sessionId: 'claude:alpha', startMessageId: ids.alphaStart, handoffMessageId: ids.alphaHandoff }] });
  assert.equal(r.members[0].handoff.messageId, ids.alphaHandoff);
  r = cmp.update(c.id, { rev: 5, members: [{ sessionId: 'claude:alpha', startMessageId: ids.alphaLater }] });
  assert.equal(r.members[0].handoff?.state, 'suggested'); assert.equal(r.members[0].handoff.messageId, ids.alphaLaterReply);
  r = cmp.update(c.id, { rev: 6, members: [{ sessionId: 'claude:alpha', startMessageId: null }] });
  assert.equal(r.members[0].start?.state, 'suggested');
  bad(() => cmp.report('nope'), 404, /unknown comparison/);
  unchanged('validation');
});

test('deleting a comparison removes only its rows; sessions, messages, usage and runs stay', (t) => {
  const { db, cmp, unchanged } = setup(t);
  const one = cmp.create({ sessionIds: FOUR });
  const two = cmp.create({ sessionIds: ['claude:alpha', 'claude:other'] });
  const out = cmp.remove(one.id);
  assert.deepEqual(out, { ok: true, id: one.id, deleted: { comparisons: 1, members: 4 } });
  assert.throws(() => cmp.report(one.id), (e) => e.status === 404);
  assert.equal(cmp.report(two.id).members.length, 2, 'another comparison of the same session is untouched');
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM session_comparison_members').get().n, 2);
  cmp.remove(two.id);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM session_comparisons').get().n, 0);
  unchanged('delete');
});

test('the HTTP routes map to the store and refuse what they do not serve', async (t) => {
  const { cmp } = setup(t);
  const body = (b) => async () => b;
  const created = await cmp.http('POST', '/api/session-comparisons', body({ sessionIds: ['claude:alpha', 'codex:gamma'] }));
  assert.equal(created.status, 201);
  assert.equal((await cmp.http('GET', '/api/session-comparisons', body(null))).body.items.length, 1);
  assert.equal((await cmp.http('GET', `/api/session-comparisons/${created.body.id}`, body(null))).body.id, created.body.id);
  assert.equal((await cmp.http('PUT', `/api/session-comparisons/${created.body.id}`, body({ rev: 1, title: 'Renamed' }))).body.title, 'Renamed');
  assert.equal(await cmp.http('PATCH', `/api/session-comparisons/${created.body.id}`, body({})), null);
  assert.equal(await cmp.http('GET', '/api/session-comparisons/a/b', body(null)), null);
  assert.equal((await cmp.http('DELETE', `/api/session-comparisons/${created.body.id}`, body(null))).body.ok, true);
});

test('a chosen start older than the latest prompts stays in the list to choose from', (t) => {
  const { db, cmp, ids } = setup(t);
  let id = db.db.prepare('SELECT max(id) AS id FROM messages').get().id;
  const add = db.db.prepare("INSERT INTO messages (id, session_id, ts, kind, text, text_chars, source) VALUES (?, 'claude:other', ?, 'user', ?, 8, 'hook')");
  for (let i = 0; i < 210; i++) { id += 1; add.run(id, T + 100 + i, `prompt ${i}`); }
  const c = cmp.create({ sessionIds: ['claude:alpha', 'claude:other'] });
  const r = cmp.update(c.id, { rev: 1, members: [{ sessionId: 'claude:other', startMessageId: ids.otherPrompt }] });
  const other = r.members.find((m) => m.sessionId === 'claude:other');
  assert.equal(other.promptsTotal, 211);
  assert.equal(other.prompts.length, 201, 'the latest 200 and the chosen one');
  assert.equal(other.prompts[0].id, ids.otherPrompt);
});

test('flow comparisons start at delivery and exclude startup, queue echoes and preceding work', (t) => {
  const { db, cmp } = setup(t);
  const sessionId = 'claude:other';
  const insert = (id, kind, text, meta, ts = 500) => db.insertMessage({
    id, kind, sessionId, ts: T + ts, text, meta, ...(kind === 'partner' ? { direction: 'in' } : {}),
  });
  insert(20, 'user', 'launch', { launchPrompt: true });
  insert(21, 'assistant', 'READY', { launchReady: true });
  insert(22, 'partner', 'queued', { type: 'step' });
  insert(23, 'partner', 'actual assignment', { type: 'step' });
  insert(24, 'tool', 'prior work');
  insert(25, 'assistant', 'prior reply', {}, 1000);
  db.q.msgUpdate.run('outbox', T + 1000, null, 25, 25, 23);
  insert(26, 'user', 'echo', { queueEcho: { stale: false } }, 1000);
  insert(27, 'user', '<task-notification><summary>Stop hook feedback</summary></task-notification>\n<system-reminder>Stop hook blocking error from command "Stop": [agent-hub] instruction</system-reminder>', {}, 1000);
  insert(28, 'assistant', 'stale', { lateQueued: {} }, 1000);
  insert(29, 'tool', 'new work', {}, 1000);
  insert(30, 'assistant', 'result', {}, 1000);
  const c = cmp.create({ sessionIds: [sessionId, 'claude:alpha'] });
  const start = (startMessageId, handoffMessageId) => cmp.update(c.id, { rev: c.rev, members: [{ sessionId, startMessageId, handoffMessageId }] });
  assert.deepEqual(c.members[0].prompts.filter(p => p.id >= 20), [{ id: 23, ts: T + 1000, flow: true, preview: 'actual assignment' }]);
  for (const id of [20, 22, 26, 27]) assert.throws(() => start(id), /start must be a prompt/);
  assert.throws(() => start(23, 25), /after the start/);
  assert.throws(() => start(23, 28), /handoff must be a reply/);
  const m = start(23).members[0];
  assert.equal(m.handoff.messageId, 30);
  assert.deepEqual(m.activity, { replies: 1, prompts: 1, toolCalls: 1, laterPrompts: 0 });
});

test('comparison flags worker exclusions without charging the lifetime total to a time window', (t) => {
  const { db, cmp, ids } = setup(t);
  const sessionId = 'claude:alpha';
  db.db.prepare("INSERT INTO usage_cursors (session_id, file, data) VALUES (?, ?, ?)").run(sessionId + '/agent-w1', '/fixture/worker', '{"pos":1,"size":1}');
  const c = cmp.create({ sessionIds: [sessionId, 'claude:beta'] });
  const report = cmp.update(c.id, { rev: c.rev, members: [{ sessionId, startMessageId: ids.alphaStart, handoffMessageId: ids.alphaHandoff }] });
  assert.equal(report.members[0].usage.workersExcluded, true);
  assert.equal(report.members[0].usage.estimatedCost, 0.05);
  assert.ok(report.flags.some(f => f.sessionId === sessionId && /worker activity/.test(f.text)));
});

test('historical review returns use the delivery time and exclude ambiguous replies', (t) => {
  const { db, cmp } = setup(t);
  const sessionId = 'claude:other';
  db.insertMessage({ id: 20, sessionId, ts: T, kind: 'hub', direction: 'in', text: 'Owner returned your review',
    meta: { type: 'step' }, deliveredAt: T + 500 });
  db.insertMessage({ id: 21, sessionId, ts: T + 500, kind: 'assistant', text: 'Previous reply' });
  db.insertMessage({ id: 22, sessionId, ts: T + 600, kind: 'assistant', text: 'Updated review' });
  const c = cmp.create({ sessionIds: [sessionId, 'claude:alpha'] });
  const m = cmp.update(c.id, { rev: c.rev, members: [{ sessionId, startMessageId: 20 }] }).members[0];
  assert.equal(m.start.ts, T + 500);
  assert.deepEqual(m.replies.map(r => r.id), [22]);
});
