// Finding an existing conversation (docs/api.md: Session collaboration): a search is loose and changes nothing; an address
// is a whole id or an exact title, and anything less sends nothing. The hub is a stand-in that has nothing but what a
// lookup may read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionDiscovery } from '../../server/core/session-discovery.mjs';
import { describe, shortId } from '../../server/core/reach.mjs';
import { shortId as shownId } from '../../ui/lib/format.js';

const NOW = Date.UTC(2026, 11, 24, 12);
const freeze = (o) => { for (const v of Object.values(o)) if (v && typeof v === 'object') freeze(v); return Object.freeze(o); };
let made = 0;
/** A session record. `at`: minutes since its last activity. */
const session = (id, name, { at = 0, ...extra } = {}) => ({ id, agent: id.split(':')[0], sessionId: id.split(':')[1], name, status: 'idle', cwd: '/work/shop', project: 'shop', branch: 'main', model: 'claude-opus-5-6', hookSeen: true, createdAt: NOW, lastEventAt: NOW - at * 60_000 - (made += 1), messages: [], outbox: [], ...extra });

/** Any other use of the hub throws, and so does any change to a session: this is what "read-only" means here. `forgotten`: records the hub keeps and does not list. */
function lookup(sessions, links = {}, forgotten = []) {
  const db = { forgottenSessionIds: () => new Set(forgotten.map((s) => s.id)), storedSession: (id) => forgotten.find((s) => s.id === id) || null };
  const hub = { db, sessions: freeze(Object.fromEntries(sessions.map((s) => [s.id, s]))), reach: (s) => describe(s), links: { assignmentsOf: (id, { state }) => { assert.equal(state, 'open'); return links[id] || []; } } };
  return new SessionDiscovery(new Proxy(hub, { get(target, key) { if (!(key in target)) throw new Error(`a lookup used hub.${String(key)}`); return target[key]; }, set() { throw new Error('a lookup changed the hub'); } }));
}
const names = ({ items }) => items.map((c) => c.name);
const ids = ({ items }) => items.map((c) => c.id);
const me = { sessionId: 'claude:aaaaaaaa-0000-4000-8000-000000000001', via: 'proof' };
/** What a refused address answers: [status, code, the ids it suggests, its text]. */
function refused(d, target, caller = me) {
  let err = null;
  assert.throws(() => d.resolveTarget(caller, target), (e) => { err = e; return true; }, `${JSON.stringify(target)} was accepted`);
  return [err.status, err.body.code, (err.body.candidates || []).map((c) => c.id), err.message];
}

const FORKS = ['6293d776', '7c01aa52', '91be3f08'].map((short) => `claude:${short}-c2ec-4bc7-ab6e-eeb87a64789e`);
const forks = () => FORKS.map((id, i) => session(id, 'Security Review', { at: i }));

test('three forks that share a name are three choices: the name picks none of them, a whole id picks one', () => {
  const d = lookup([session(me.sessionId, 'Checkout work'), ...forks()]);
  const found = d.find(me, { name: 'Security Review' });
  assert.deepEqual([ids(found), found.total], [FORKS, 3]);
  assert.throws(() => d.resolveTarget(me, { name: 'Security Review' }), (err) => {
    assert.deepEqual([err.status, err.body?.code ?? err.code], [409, 'ambiguous_target']);
    assert.match(err.message, /^3 conversations are called "Security Review"; nothing was sent/);
    assert.deepEqual((err.body ?? err).candidates, found.items, 'the same candidates a lookup shows');
    return true;
  });
  for (const id of FORKS) for (const target of [{ id }, { id: id.slice(7) }, { id: ` ${id.toUpperCase().replace('CLAUDE', 'claude')} ` }]) assert.equal(d.resolveTarget(me, target).id, id);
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

test('a search compares names the way people type them; an address takes the title as it is written', () => {
  const d = lookup([session(FORKS[0], 'Verificare  finală'), session(FORKS[1], 'Security review of the checkout')]);
  assert.deepEqual(names(d.find(me, { name: 'FINALA' })), ['Verificare  finală']);
  assert.equal(d.resolveTarget(me, { name: ' Verificare  finală ' }).id, FORKS[0], 'spaces around it are not part of it');
  assert.equal(d.resolveTarget(me, { name: 'Verificare  finală'.normalize('NFD') }).id, FORKS[0], 'nor is the way its letters are encoded');
  for (const [name, near] of [['Security review', FORKS[1]], ['verificare finala', FORKS[0]]]) {
    const [status, code, suggested, text] = refused(d, { name });
    assert.deepEqual([status, code, suggested], [404, 'unknown_session', [near]]);
    assert.match(text, /is called exactly "[^"]+"; nothing was sent\. 1 comes close: if that is the one, address it by its whole id\.$/);
  }
  assert.deepEqual(refused(d, { name: 'Release' }), [404, 'unknown_session', [], 'no listed conversation is called exactly "Release"; nothing was sent. Look with agenthub_session_find.']);
});

test('a title that only looks like the one asked for gets nothing: marks, width and case can make another word', () => {
  for (const [asked, listed] of [['カード', 'ガード'], ['は', 'ぱ'], ['कमल', 'कमला'], ['Краи', 'Край'], ['Ma so', 'Mã số'], ['resume plan', 'Résumé plan'], ['abc plan', 'ＡＢＣ plan'], ['opus 3', 'Opus 3']]) {
    const twin = session(FORKS[0], listed); const meant = session(FORKS[1], asked);
    assert.deepEqual(refused(lookup([twin]), { name: asked }).slice(0, 3), [404, 'unknown_session', [twin.id]], `"${asked}" is not "${listed}"`);
    assert.equal(lookup([twin, meant]).resolveTarget(me, { name: asked }).id, meant.id, `"${asked}" is still an address beside "${listed}"`);
    assert.deepEqual(ids(lookup([twin]).find(me, { name: asked })), [twin.id], 'a search still finds it');
  }
});

test('a conversation without a title is not addressed by the stand-in it is shown under', () => {
  const id = 'codex:019b50aa-1c2e-7d31-9a55-0d6b9c1e4f01'; const d = lookup([session(id, null)]);
  const [{ name }] = d.find(me).items; assert.equal(name, 'shop 019b50aa-1c2e');
  assert.deepEqual(refused(d, { name }).slice(0, 3), [404, 'unknown_session', [id]]);
});

test('Codex threads started in the same minute: the short id shown tells them apart, and none is an address', () => {
  const [one, two] = ['019b50aa-1c2e-7d31-9a55-0d6b9c1e4f01', '019b50aa-9f10-7a02-8b44-7e1f2a3b4c5d'].map((id) => `codex:${id}`);
  const d = lookup([session(one, 'Totals review'), session(two, 'Totals review', { at: 1 })]);
  const found = d.find(me, { id: '019b50aa' });
  assert.deepEqual([ids(found), found.items.map((c) => c.shortId), found.note], [[one, two], ['019b50aa-1c2e', '019b50aa-9f10'], undefined]);
  assert.deepEqual(ids(d.find(me, { id: '019b50aa-9f10' })), [two], 'what is shown finds it');
  assert.deepEqual(refused(d, { id: '019b50aa' }).slice(0, 3), [404, 'unknown_session', [one, two]]);
  assert.deepEqual(refused(d, { id: '019b50aa-9f10' }).slice(0, 3), [404, 'unknown_session', [two]], 'also when only one has it');
  assert.equal(d.resolveTarget(me, { id: one.toUpperCase().replace('CODEX', 'codex') }).id, one);
  for (const id of ['019b50a', 'claude:019b50aa-1c2e', `claude:${one.slice(6)}`, 'zzzzzzzz', 'Totals review']) assert.deepEqual(refused(d, { id }).slice(0, 3), [404, 'unknown_session', []], `${id}: too short, another provider, or no id at all`);
});

test('a short id whose conversation is gone from the list does not become its neighbour\'s address', () => {
  const [gone, left] = ['codex:0192f3a1-1111-7d31-9a55-0d6b9c1e4f01', 'codex:0192f3a1-2222-7a02-8b44-7e1f2a3b4c5d'];
  const neighbour = session(left, 'Something else');
  for (const [why, d] of [['archived in Codex', lookup([session(gone, 'Totals review', { codexArchived: true }), neighbour])], ['forgotten', lookup([neighbour], {}, [session(gone, 'Totals review')])]]) { // `why` as the answer says it
    const [status, code, suggested, text] = refused(d, { id: '0192f3a1' });
    assert.deepEqual([status, code, suggested], [404, 'unknown_session', [left]], why);
    assert.match(text, /1 conversation with an id that starts like this is not listed .* Ask the user which one is meant/, why);
    const found = d.find(me, { id: 'codex:0192f3a1' });
    assert.deepEqual([ids(found), found.total], [[left], 1], why); assert.match(found.note, /^1 conversation .* is not listed/, `${why}: the only one a search finds need not be the one that was meant`);
    const whole = refused(d, { id: gone }), said = new RegExp(`That conversation is not listed: it was ${why}`);
    assert.deepEqual(whole.slice(0, 3), [404, 'unknown_session', []], `${why}: its whole id does not lead to the neighbour`);
    assert.match(whole[3], said); assert.match(d.find(me, { id: gone }).note, said);
    assert.equal(d.resolveTarget(me, { id: left }).id, left); assert.equal(d.find(me, { id: left }).note, undefined, 'a whole id leaves no doubt');
  }
  const helper = lookup([session(gone, 'Helper', { helper: true }), neighbour], {}, [session('codex:0192f3a1-3333-7a02-8b44-7e1f2a3b4c5d', 'Old helper', { helper: true })]);
  assert.equal(helper.find(me, { id: '0192f3a1' }).note, undefined, 'a helper thread is never the one a person means');
});

test('the short id is the same in the hub and in the UI: longer where the first eight characters are only a time', () => {
  for (const [id, short] of [['codex:019b50aa-1c2e-7d31-9a55-0d6b9c1e4f01', '019b50aa-1c2e'], ['claude:5762fee5-1e9a-43d5-9e8a-21b0978b3fd8', '5762fee5'], ['claude:test-session', 'test-ses'], ['', '']]) {
    assert.deepEqual([shortId({ id }), shownId({ id }), shortId({ sessionId: id.replace(/^\w+:/, '') })], [short, short, short]);
  }
  assert.equal(shortId(null), '');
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
  for (const target of [{ id: me.sessionId }, { name: 'Security Review' }]) assert.deepEqual(refused(alone, target).slice(0, 3), [400, 'self_target', []]);
  for (const target of [{ id: 'aaaaaaaa' }, { name: 'security review' }]) assert.deepEqual(refused(alone, target).slice(0, 3), [404, 'unknown_session', []], 'it does not suggest itself');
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
