// Finding an existing conversation (docs/api.md: Session collaboration): a name narrows the choice and never makes it, an
// id decides, and a lookup changes nothing. The hub is a stand-in that has nothing but what a lookup may read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionDiscovery } from '../../server/core/session-discovery.mjs';
import { describe } from '../../server/core/reach.mjs';

const NOW = Date.UTC(2026, 11, 24, 12);
const freeze = (o) => { for (const v of Object.values(o)) if (v && typeof v === 'object') freeze(v); return Object.freeze(o); };
let made = 0;
/** A session record. `at`: minutes since its last activity. */
const session = (id, name, { at = 0, ...extra } = {}) => ({ id, agent: id.split(':')[0], sessionId: id.split(':')[1], name, status: 'idle', cwd: '/work/shop', project: 'shop', branch: 'main', model: 'claude-opus-5-6', hookSeen: true, createdAt: NOW, lastEventAt: NOW - at * 60_000 - (made += 1), messages: [], outbox: [], ...extra });

/** Any other use of the hub throws, and so does any change to a session: this is what "read-only" means here. */
function lookup(sessions, links = {}) {
  const hub = { sessions: freeze(Object.fromEntries(sessions.map((s) => [s.id, s]))), reach: (s) => describe(s), links: { assignmentsOf: (id, { state }) => { assert.equal(state, 'open'); return links[id] || []; } } };
  return new SessionDiscovery(new Proxy(hub, { get(target, key) { if (!(key in target)) throw new Error(`a lookup used hub.${String(key)}`); return target[key]; }, set() { throw new Error('a lookup changed the hub'); } }));
}
const names = ({ items }) => items.map((c) => c.name);
const ids = ({ items }) => items.map((c) => c.id);
const me = { sessionId: 'claude:aaaaaaaa-0000-4000-8000-000000000001', via: 'proof' };

const FORKS = ['6293d776', '7c01aa52', '91be3f08'].map((short) => `claude:${short}-c2ec-4bc7-ab6e-eeb87a64789e`);
const forks = () => FORKS.map((id, i) => session(id, 'Security Review', { at: i }));

test('three forks that share a name are three choices: the name picks none of them, an id picks one', () => {
  const d = lookup([session(me.sessionId, 'Checkout work'), ...forks()]);
  const found = d.find(me, { name: 'Security Review' });
  assert.deepEqual([ids(found), found.total], [FORKS, 3]);
  assert.throws(() => d.resolveTarget(me, { name: 'Security Review' }), (err) => {
    assert.deepEqual([err.status, err.body?.code ?? err.code], [409, 'ambiguous_target']);
    assert.match(err.message, /^3 conversations are called "Security Review"; nothing was sent/);
    assert.deepEqual((err.body ?? err).candidates, found.items, 'the same candidates a lookup shows');
    return true;
  });
  for (const id of FORKS) for (const target of [{ id }, { id: id.slice(7) }, { id: id.slice(7, 15) }]) assert.equal(d.resolveTarget(me, target).id, id);
});

test('a candidate shows what tells it apart: folder, branch, app, reach, identity and what it already takes part in', () => {
  const party = (id, name) => ({ id, shortId: id.slice(7, 15), name, provider: 'claude', app: { id: 'claude-desktop' } });
  const [a, b] = FORKS;
  const d = lookup([...forks().slice(0, 1), session(b, 'Security Review', { at: 1, cwd: '/work/shop-2', branch: 'fix', status: 'ended', entrypoint: 'cli' })], { [a]: [{ id: 'sa0123456789', role: 'review', state: 'open', task: 'not part of a candidate', caller: party(me.sessionId, 'Checkout work'), target: party(a, 'Security Review') }] });
  const [first, second] = d.find(null, { name: 'security' }).items;
  assert.deepEqual(first.assignments, [{ id: 'sa0123456789', role: 'review', state: 'open', with: { id: me.sessionId, shortId: 'aaaaaaaa', name: 'Checkout work', provider: 'claude' } }]);
  assert.deepEqual([second.cwd, second.branch, second.status, second.reach.key, second.app.kind, second.self], ['/work/shop-2', 'fix', 'ended', 'reopen', 'terminal', false]);
  assert.deepEqual(Object.keys(second), ['id', 'shortId', 'name', 'provider', 'project', 'cwd', 'branch', 'model', 'status', 'lastActivityAt', 'app', 'reach', 'identity', 'assignments', 'self']);
});

test('names are compared the way people type them; a target needs the whole title', () => {
  const d = lookup([session(FORKS[0], 'Verificare  finală'), session(FORKS[1], 'Security review of the checkout')]);
  assert.deepEqual(names(d.find(me, { name: 'FINALA' })), ['Verificare  finală']);
  assert.equal(d.resolveTarget(me, { name: ' verificare finala ' }).id, FORKS[0]);
  assert.throws(() => d.resolveTarget(me, { name: 'Security review' }), (err) => { assert.deepEqual([err.status, err.body?.code ?? err.code], [404, 'unknown_session']); assert.match(err.message, /1 contains it, look with agenthub_session_find/); return true; });
  assert.throws(() => d.resolveTarget(me, { name: 'Release' }), /is called exactly "Release"; look with agenthub_session_find/);
});

test('two Codex threads started in the same minute share their short id: it asks, the whole id decides', () => {
  const [one, two] = ['019b50aa-1c2e-7d31-9a55-0d6b9c1e4f01', '019b50aa-9f10-7a02-8b44-7e1f2a3b4c5d'].map((id) => `codex:${id}`);
  const d = lookup([session(one, 'Thread one'), session(two, 'Thread two')]);
  assert.throws(() => d.resolveTarget(me, { id: '019b50aa' }), { status: 409 });
  assert.equal(d.find(me, { id: '019b50aa' }).total, 2);
  assert.equal(d.resolveTarget(me, { id: '019b50aa-9' }).id, two);
  assert.equal(d.resolveTarget(me, { id: one.toUpperCase() }).id, one);
  for (const id of ['019b50a', 'claude:019b50aa-1c2e', 'zzzzzzzz', 'Thread one']) assert.throws(() => d.resolveTarget(me, { id }), { status: 404 }, `${id}: too short, another provider, or no id at all`);
});

test('filters narrow the list; live ones come first, then the most recent, and total counts all of them', () => {
  const d = lookup([
    session('claude:00000001-0000-4000-8000-000000000000', 'Old but live', { at: 90 }),
    session('claude:00000002-0000-4000-8000-000000000000', 'Just ended', { at: 1, status: 'ended' }),
    session('codex:00000003-0000-7000-8000-000000000000', 'Pricing', { at: 5, model: 'gpt-5.6-codex', cwd: '/work/pricing', project: 'pricing', status: 'working' }),
    session('codex:00000004-0000-7000-8000-000000000000', 'Asks something', { at: 9, model: 'gpt-5.6-codex', cwd: '/trees/shop-fix', project: 'shop-fix', mainRoot: '/work/shop', status: 'working', attention: { type: 'permission_prompt' } }),
  ]);
  assert.deepEqual(names(d.find(me)), ['Pricing', 'Asks something', 'Old but live', 'Just ended']);
  assert.deepEqual(names(d.find(me, { provider: 'codex' })), ['Pricing', 'Asks something']);
  assert.deepEqual(names(d.find(me, { project: '/work/shop/' })), ['Asks something', 'Old but live', 'Just ended'], 'a worktree belongs to its repository');
  assert.deepEqual(names(d.find(me, { model: 'opus' })), ['Old but live', 'Just ended']);
  for (const [status, expected] of [['ended', ['Just ended']], ['needs-input', ['Asks something']], ['idle', ['Old but live']], ['working', ['Pricing', 'Asks something']]]) assert.deepEqual(names(d.find(me, { status })), expected, status);
  assert.deepEqual(names(d.find(me, { name: 'e', provider: 'claude', status: 'idle' })), ['Old but live'], 'filters combine');
  const page = d.find(me, { limit: 1 }); assert.deepEqual([names(page), page.total], [['Pricing'], 4]);
  assert.deepEqual(d.find(me, { name: 'nothing like it' }), { items: [], total: 0 });
  assert.equal(lookup(Array.from({ length: 30 }, (_, i) => session(`claude:${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, 'Many'))).find(me).items.length, 20);
});

test('helper threads, threads archived in Codex and the hub\'s own records never appear, not even by their id', () => {
  const hidden = [session('codex:11111111-0000-7000-8000-000000000000', 'Helper', { helper: true }), session('codex:22222222-0000-7000-8000-000000000000', 'Archived', { codexArchived: true }), session('system:33333333', 'Other')];
  const d = lookup(hidden);
  assert.equal(d.find(me).total, 0);
  for (const s of hidden) { assert.equal(d.find(me, { id: s.id }).total, 0); assert.throws(() => d.resolveTarget(me, { id: s.id }), { status: 404 }); assert.throws(() => d.resolveTarget(me, { name: s.name }), { status: 404 }); }
});

test('the calling conversation is marked in the list and is never the target', () => {
  const d = lookup([session(me.sessionId, 'Security Review'), session(FORKS[0], 'Security Review', { at: 3 })]);
  assert.deepEqual(d.find(me).items.map((c) => c.self), [true, false]); assert.deepEqual(d.find(null).items.map((c) => c.self), [false, false]);
  assert.equal(d.resolveTarget(me, { name: 'Security Review' }).id, FORKS[0], 'its own name does not make the other one ambiguous');
  const alone = lookup([session(me.sessionId, 'Security Review')]);
  for (const target of [{ id: me.sessionId }, { id: 'aaaaaaaa' }, { name: 'security review' }]) assert.throws(() => alone.resolveTarget(me, target), (err) => { assert.deepEqual([err.status, err.body?.code ?? err.code], [400, 'self_target']); return true; });
});

test('a worker does not get to look through the user\'s conversations; coordinators, flow roles and the owner do', () => {
  const d = lookup(forks());
  const worker = { ...me, agentId: 'ag1', role: 'worker' };
  for (const attempt of [() => d.find(worker, {}), () => d.resolveTarget(worker, { id: FORKS[0] })]) assert.throws(attempt, (err) => { assert.deepEqual([err.status, err.body?.code ?? err.code], [403, 'worker_scope']); assert.match(err.message, /ask your coordinator/); return true; });
  for (const caller of [null, me, { ...me, agentId: 'ag2', role: 'coordinator' }, { ...me, runId: 'run1', role: 'worker' }]) { assert.equal(d.find(caller, {}).total, 3); assert.equal(d.resolveTarget(caller, { id: FORKS[0] }).id, FORKS[0]); }
});

test('arguments that would silently match everything, or nothing, are refused', () => {
  const d = lookup(forks());
  for (const filters of [{ title: 'Security' }, { provider: 'gemini' }, { status: 'busy' }, { name: ['x'] }, { limit: 0 }, { limit: 101 }, { limit: 'many' }]) assert.throws(() => d.find(me, filters), (err) => { assert.deepEqual([err.status, err.body?.code ?? err.code], [400, 'filter'], JSON.stringify(filters)); return true; });
  assert.equal(d.find(me, { name: '', id: null, project: undefined, limit: '2' }).items.length, 2, 'what is left empty is no filter');
  for (const target of [undefined, null, 'Security Review', {}, { id: '' }, { name: '  ' }, { id: 7 }, { name: {} }]) assert.throws(() => d.resolveTarget(me, target), (err) => { assert.deepEqual([err.status, err.body?.code ?? err.code], [400, 'target'], JSON.stringify(target)); return true; });
});
