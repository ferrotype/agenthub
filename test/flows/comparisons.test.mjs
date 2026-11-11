import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startCodeHub as startHub } from '../code-fixture.mjs';
import { makeRepo } from '../helpers.mjs';
import { expandComparison } from '../../server/flows/comparisons.mjs';
import { validateFlow } from '../../server/flows/engine.mjs';

const base = JSON.parse(fs.readFileSync(new URL('../../flows/parallel-research.json', import.meta.url)));
test('comparison requires a bounded worker list and preserves independent instructions', () => {
  assert.throws(() => expandComparison(base, []));
  assert.throws(() => expandComparison(base, Array(13).fill({})));
  const f = expandComparison(base, [{ instructions: 'Measure latency' }, { instructions: 'Minimize dependencies' }]);
  assert.deepEqual(Object.keys(f.roles), ['coordinator','worker1','worker2']);
  assert.equal(f.comparison.workers[1].instructions, 'Minimize dependencies');
  assert.equal(Object.keys(base.roles).length, 1);
});

test('parallel results are independent, gathered before comparison, and await the owner choice', async t => {
  const h = await startHub(); t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true }); });
  for (const sid of ['c','a','b']) await h.hook('claude', sid, 'SessionStart');
  const req = { flowId: base.id, bindings: { coordinator: 'claude:c', worker1: 'claude:a', worker2: 'claude:b' }, params: { task: 'Compare search algorithms' }, workers: [{ instructions: 'Optimize latency' }, { instructions: 'Optimize memory' }] };
  const started = await h.api('/api/runs', req); assert.equal(started.status, 200, JSON.stringify(started.body));
  const id = started.body.id;
  const turn = async (sid, text) => { await h.hook('claude', sid, 'UserPromptSubmit', { prompt: 'continue' }); return h.hook('claude', sid, 'Stop', { last_assistant_message: text }); };
  await turn('c', 'Shared brief: compare throughput and memory.');
  // Child run records precede asynchronous baseline capture and prompt delivery.
  // Both workers must have received their work before either can answer it.
  let state = await h.until(s => s.runs.filter(r => r.parentRunId === id).length === 2 &&
    ['claude:a', 'claude:b'].every(id => s.sessions.find(session => session.id === id)?.pendingCount > 0));
  const children = state.runs.filter(r => r.parentRunId === id);
  assert.equal(children.length, 2, h.log());
  assert.ok(children.every(r => r.status === 'running'));
  assert.equal(state.runs.find(r => r.id === id).step, 'workers');
  const a = (await h.api('/api/sessions/claude:a')).body;
  assert.ok(a.outbox.some(m => m.text.includes('Optimize latency') && m.text.includes('Shared brief:')));
  assert.ok(!a.outbox.some(m => m.text.includes('Optimize memory')));
  await turn('b', 'Memory result: linear scan uses constant memory.');
  state = (await h.api('/api/state')).body;
  assert.equal(state.runs.find(r => r.id === id).step, 'workers');
  await turn('a', 'Latency result: indexed lookup is fastest.');
  state = await h.until(s => s.runs.find(r => r.id === id)?.step === 'compare');
  assert.equal(state.runs.find(r => r.id === id).step, 'compare', h.log());
  const c = (await h.api('/api/sessions/claude:c')).body;
  assert.ok(c.outbox.some(m => m.text.includes('Memory result') && m.text.includes('Latency result')));
  await turn('c', 'Option 1 is fastest; option 2 is smaller. Recommendation: option 1.');
  state = await h.until(s => s.runs.find(r => r.id === id)?.status === 'paused');
  assert.equal(state.runs.find(r => r.id === id).step, 'choice');
  assert.equal((await h.api(`/api/runs/${id}/comparison/choose`, { role: 'coordinator' })).status, 400);
  const chosen = await h.api(`/api/runs/${id}/comparison/choose`, { role: 'worker2' });
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  assert.equal(chosen.body.status, 'done');
  assert.equal(chosen.body.comparison.selected, 'worker2');
});

test('implementation rejects shared checkouts before starting sessions', async t => {
  const h = await startHub(); t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true }); });
  for (const sid of ['c','a','b']) await h.hook('claude', sid, 'SessionStart');
  const r = await h.api('/api/runs', { flowId: 'parallel-implementation', bindings: { coordinator:'claude:c', worker1:'claude:a', worker2:'claude:b' }, params:{ task:'Implement search' }, workers:[{},{}] });
  assert.equal(r.status, 400); assert.match(r.body.error, /separate folders/);
  assert.equal((await h.api('/api/state')).body.runs.length, 0);
});

test('stopping the parent stops children; a failed alternative retries without replacing its successful peer', async t => {
  const h=await startHub();t.after(async()=>{await h.stop();fs.rmSync(h.tmp,{recursive:true,force:true});});
  for(const sid of ['c','a','b'])await h.hook('claude',sid,'SessionStart');
  const r=(await h.api('/api/runs',{flowId:base.id,bindings:{coordinator:'claude:c',worker1:'claude:a',worker2:'claude:b'},params:{task:'Explore options'},workers:[{},{}]})).body;
  const turn=async(sid,text)=>{await h.hook('claude',sid,'UserPromptSubmit',{prompt:'go'});await h.hook('claude',sid,'Stop',{last_assistant_message:text});};
  await turn('c','Shared brief');
  let state=await h.until(s=>s.runs.filter(x=>x.parentRunId===r.id).length===2);
  const children=state.runs.filter(x=>x.parentRunId===r.id);
  const a=children.find(x=>x.parentRole==='worker1');const b=children.find(x=>x.parentRole==='worker2');
  await turn('a','Successful option A');
  await h.api(`/api/runs/${b.id}/stop`,{});
  await h.until(s=>s.runs.find(x=>x.id===r.id)?.step==='compare');
  await turn('c','A succeeded; B stopped.');
  assert.equal((await h.api(`/api/runs/${r.id}/comparison/choose`,{role:'worker2'})).status,400);
  const retry=await h.api(`/api/runs/${r.id}/comparison/retry`,{role:'worker2'});assert.equal(retry.status,200,JSON.stringify(retry.body));
  state=(await h.api('/api/state')).body;
  assert.equal(state.runs.filter(x=>x.parentRunId===r.id).length,3);
  assert.equal(state.runs.find(x=>x.id===a.id).status,'done');
  assert.equal(state.runs.find(x=>x.id===r.id).step,'workers');
  await h.api(`/api/runs/${r.id}/stop`,{});
  state=(await h.api('/api/state')).body;
  assert.ok(state.runs.filter(x=>x.parentRunId===r.id).every(x=>!['starting','running','paused'].includes(x.status)));
});

test('restart preserves parallel children and does not dispatch duplicates', async t => {
  let h=await startHub();const home=h.tmp;
  t.after(async()=>{await h.stop();fs.rmSync(home,{recursive:true,force:true});});
  for(const sid of ['c','a','b'])await h.hook('claude',sid,'SessionStart');
  const r=(await h.api('/api/runs',{flowId:base.id,bindings:{coordinator:'claude:c',worker1:'claude:a',worker2:'claude:b'},params:{task:'Compare approaches'},workers:[{},{}]})).body;
  await h.hook('claude','c','UserPromptSubmit',{prompt:'go'});await h.hook('claude','c','Stop',{last_assistant_message:'Shared brief'});
  let state=await h.until(s=>s.runs.filter(x=>x.parentRunId===r.id).length===2);
  const ids=state.runs.filter(x=>x.parentRunId===r.id).map(x=>x.id).sort();
  await h.stop();h=await startHub({home});
  for(const sid of ['a','b']){await h.hook('claude',sid,'UserPromptSubmit',{prompt:'continue'});await h.hook('claude',sid,'Stop',{last_assistant_message:'Result '+sid});}
  state=await h.until(s=>s.runs.find(x=>x.id===r.id)?.step==='compare');
  assert.equal(state.runs.find(x=>x.id===r.id).step,'compare',h.log());
  assert.deepEqual(state.runs.filter(x=>x.parentRunId===r.id).map(x=>x.id).sort(),ids);
});


test('independent implementations repair their own failed tests before comparison', async t => {
  const h = await startHub();
  t.after(async () => { await h.stop(); fs.rmSync(h.tmp, {recursive:true, force:true}); });
  const folders = {};
  for (const sid of ['c','a','b']) {
    folders[sid] = makeRepo(path.join(h.tmp,sid));
    await h.hook('claude',sid,'SessionStart',{cwd:folders[sid]});
  }
  const r = await h.api('/api/runs',{flowId:'parallel-implementation',bindings:{coordinator:'claude:c',worker1:'claude:a',worker2:'claude:b'},params:{task:'Build independent alternatives',testCommand:'test -f passed.txt'},workers:[{},{}]});
  assert.equal(r.status,200,JSON.stringify(r.body));
  const id = r.body.id;
  const turn = async (sid,text) => {
    const child = (await h.api('/api/runs')).body.find(r => r.parentRunId === id && r.bindings.worker === `claude:${sid}`);
    if (child) {
      if (execFileSync('git', ['branch','--show-current'], { cwd: folders[sid], encoding: 'utf8' }).trim() !== child.gitPlan.branch) execFileSync('git', ['switch','-c',child.gitPlan.branch], { cwd: folders[sid], stdio: 'pipe' });
      execFileSync('git', ['add','-A'], { cwd: folders[sid] });
      execFileSync('git', ['-c','user.email=t@t','-c','user.name=t','commit','--allow-empty','-qm','Worker implementation'], { cwd: folders[sid] });
    }
 await h.hook('claude',sid,'UserPromptSubmit',{prompt:'go',cwd:folders[sid]}); await h.hook('claude',sid,'Stop',{last_assistant_message:text,cwd:folders[sid]}); };
  await turn('c','Return tested alternatives.');
  const ready = await h.until(s => ['a','b'].every(sid => s.sessions.some(x => x.id === `claude:${sid}` && x.pendingCount > 0)));
  assert.ok(['a','b'].every(sid => ready.sessions.some(x => x.id === `claude:${sid}` && x.pendingCount > 0)), 'both worker prompts must be queued before their simulated turns');
  await turn('a','Initial implementation A');
  let state = await h.until(s => s.runs.some(x => x.parentRunId===id && x.parentRole==='worker1' && x.step==='work' && x.visits.work === 2));
  assert.equal(state.runs.find(x => x.parentRunId===id && x.parentRole==='worker1').step,'work',h.log());
  const a = (await h.api('/api/sessions/claude:a')).body;
  assert.ok([...a.outbox, ...a.messages].some(m => m.text.includes('Fix the failed checks') && m.text.includes('test -f passed.txt')), 'repair feedback is queued or already delivered by the Stop hook');
  fs.writeFileSync(path.join(folders.b,'passed.txt'),'B');
  await turn('b','Completed alternative B');
  assert.equal((await h.api(`/api/runs/${id}`)).body.step,'workers');
  fs.writeFileSync(path.join(folders.a,'passed.txt'),'A');
  await turn('a','Repaired alternative A');
  state = await h.until(s => s.runs.find(x => x.id===id)?.step==='compare');
  assert.equal(state.runs.find(x => x.id===id).step,'compare',h.log());
  const c = (await h.api('/api/sessions/claude:c')).body;
  assert.ok(c.outbox.some(m => m.text.includes('Repaired alternative A') && m.text.includes('Completed alternative B') && m.text.includes('Tests pass: passed')));
});

for (const implicit of [false, true]) test(`legacy comparison resumes its frozen ${implicit ? 'implicit compare' : 'route.default'} target without round markers`, async t => {
  let h = await startHub(); const home = h.tmp;
  t.after(async () => { await h.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  for (const sid of ['c', 'a', 'b']) await h.hook('claude', sid, 'SessionStart');
  const legacy = structuredClone(base); legacy.id = 'legacy-comparison';
  const workers = legacy.steps.find(s => s.id === 'workers'); delete workers.next; workers.route = { default: 'compare' };
  assert.equal((await h.api(`/api/flows/${legacy.id}`, legacy, 'PUT')).status, 200);
  const started = await h.api('/api/runs', { flowId: legacy.id, bindings: { coordinator: 'claude:c', worker1: 'claude:a', worker2: 'claude:b' }, params: { task: 'Compare legacy alternatives' }, workers: [{}, {}] });
  assert.equal(started.status, 200, JSON.stringify(started.body)); const id = started.body.id;
  const turn = async (sid, text) => { await h.hook('claude', sid, 'UserPromptSubmit', { prompt: 'go' }); await h.hook('claude', sid, 'Stop', { last_assistant_message: text }); };
  await turn('c', 'Legacy brief');
  const state = await h.until(s => s.runs.filter(r => r.parentRunId === id).length === 2 && ['claude:a', 'claude:b'].every(id => s.sessions.find(s => s.id === id)?.pendingCount > 0));
  const children = state.runs.filter(r => r.parentRunId === id).map(r => r.id).sort(); assert.equal(children.length, 2);
  // Editing the reusable definition must not change the route of the frozen run after restart.
  workers.next = 'done'; delete workers.route;
  assert.equal((await h.api(`/api/flows/${legacy.id}`, legacy, 'PUT')).status, 200);
  await h.stop();
  const db = new DatabaseSync(path.join(home, 'hub', 'state.db'));
  try {
    db.exec('BEGIN');
    // Construct the old snapshot only in this disposable fixture, then restore its immutability before restart.
    const immutable = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'runs_flow_snapshot_immutable'").get().sql;
    if (implicit) db.exec('DROP TRIGGER runs_flow_snapshot_immutable');
    for (const rid of [id, ...children]) {
      const row = db.prepare('SELECT data, flow_snapshot FROM runs WHERE id = ?').get(rid), data = JSON.parse(row.data), frozen = JSON.parse(row.flow_snapshot);
      delete data.comparisonRound; if (data.comparison) delete data.comparison.round;
      if (rid === id && implicit) delete frozen.steps.find(s => s.id === 'workers').route;
      db.prepare('UPDATE runs SET data = ?, flow_snapshot = ? WHERE id = ?').run(JSON.stringify(data), JSON.stringify(frozen), rid);
    }
    if (implicit) db.exec(immutable);
    db.exec('COMMIT');
  } finally { db.close(); }
  h = await startHub({ home });
  await turn('a', 'Legacy A'); await turn('b', 'Legacy B');
  const resumed = await h.until(s => s.runs.find(r => r.id === id)?.step === 'compare');
  assert.equal(resumed.runs.find(r => r.id === id).step, 'compare', h.log());
  assert.deepEqual(resumed.runs.filter(r => r.parentRunId === id).map(r => r.id).sort(), children, 'no duplicate worker runs after upgrade');
  const coordinator = (await h.api('/api/sessions/claude:c')).body;
  assert.ok(coordinator.outbox.some(m => m.text.includes('Legacy A') && m.text.includes('Legacy B')));
});

const brainstorm = JSON.parse(fs.readFileSync(new URL('../../flows/brainstorm.json', import.meta.url)));
const plan = (title) => ({ schema: 'plan.v1', title, goal: 'Cache search results.', assumptions: [], steps: [{ id: 's1', title: 'Add the cache', files: [{ path: 'src/cache.js', change: 'create it' }], details: 'LRU in memory', verify: 'npm test', dependsOn: [] }], verification: ['npm test'], risks: [], openQuestions: [] });

test('a discussion needs no choice step; comparisons accept next or route.default on parallel workers', () => {
  assert.deepEqual(validateFlow(brainstorm), []);
  assert.ok(validateFlow({ ...base, steps: base.steps.filter(s => s.id !== 'choice') }).some(e => /needs the choice step/.test(e)));
  assert.ok(validateFlow({ ...brainstorm, steps: brainstorm.steps.map(s => s.id === 'workers' ? { id: 'workers', role: 'coordinator', label: 'Round', next: 'synthesize' } : s) }).some(e => /workers step needs parallel/.test(e)));
  assert.ok(validateFlow({ ...brainstorm, comparison: { mode: 'debate' } }).some(e => /discussion mode/.test(e)));
  for (const source of [base, brainstorm]) {
    const legacy = structuredClone(source), workers = legacy.steps.find(s => s.id === 'workers');
    workers.route = { default: workers.next }; delete workers.next;
    assert.deepEqual(validateFlow(legacy), []);
    delete workers.route;
    assert.ok(validateFlow(legacy).some(e => /next step or route.default/.test(e)));
  }
  // Number params: min and max are numbers, min does not exceed max, and the default lies inside them.
  const withRounds = (rounds) => ({ ...brainstorm, params: { ...brainstorm.params, rounds: { ...brainstorm.params.rounds, ...rounds } } });
  assert.deepEqual(validateFlow(withRounds({ max: 12 })), []);
  assert.ok(validateFlow(withRounds({ default: 0 })).some(e => /param rounds: the default 0 is outside min\/max/.test(e)));
  assert.ok(validateFlow(withRounds({ max: 2, default: 3 })).some(e => /the default 3 is outside/.test(e)));
  assert.ok(validateFlow(withRounds({ min: 5, max: 2, default: 3 })).some(e => /min must not exceed max/.test(e)));
  assert.ok(validateFlow(withRounds({ min: 'one' })).some(e => /param rounds: min must be a number/.test(e)));
  const f = expandComparison(brainstorm, [{}, { label: 'Skeptic' }]);
  assert.equal(f.roles.worker1.label, 'Participant 1'); assert.equal(f.roles.worker2.label, 'Skeptic'); assert.equal(f.roles.worker1.hint, 'Brainstorm participant');
});

test('a brainstorm repeats the parallel step per round with the synthesis and the previous contributions, survives a restart mid-round, and ends in a plan', async t => {
  let h = await startHub(); const home = h.tmp;
  t.after(async () => { await h.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  for (const sid of ['c','a','b']) await h.hook('claude', sid, 'SessionStart');
  const turn = async (sid, text) => { await h.hook('claude', sid, 'UserPromptSubmit', { prompt: 'go' }); return h.hook('claude', sid, 'Stop', { last_assistant_message: text }); };
  const inbox = async (sid) => { const b = (await h.api(`/api/sessions/claude:${sid}`)).body; return [...(b.outbox || []), ...(b.messages || [])]; };
  const started = await h.api('/api/runs', { flowId: 'brainstorm', bindings: { coordinator: 'claude:c', worker1: 'claude:a', worker2: 'claude:b' }, params: { task: 'How should we cache search results?', rounds: 3 }, workers: [{ instructions: 'Think about latency' }, { instructions: 'Think about memory' }] });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const id = started.body.id;
  const kids = (s) => s.runs.filter(r => r.parentRunId === id);
  const parent = (s) => s.runs.find(r => r.id === id);
  const queued = (s) => ['claude:a', 'claude:b'].every(x => s.sessions.find(ss => ss.id === x)?.pendingCount > 0);
  await turn('c', 'Brief: compare caching strategies for search.');
  let state = await h.until(s => kids(s).length === 2 && queued(s));
  assert.equal(kids(state).length, 2, h.log());
  assert.ok(kids(state).every(r => r.comparisonRound === 1 && r.status === 'running'));
  assert.equal(parent(state).step, 'workers'); assert.equal(parent(state).comparison.round, 1); assert.deepEqual(parent(state).comparison.rounds, []);
  let a = await inbox('a');
  const first = a.find(m => m.text.includes('brainstorm run') && m.text.includes('round 1'));
  assert.ok(first, 'round 1 prompt');
  assert.ok(first.text.includes('first round') && first.text.includes('Think about latency') && first.text.includes('Brief: compare caching'));
  assert.ok(!a.some(m => m.text.includes('Think about memory')));
  await turn('a', 'Answer A1: cache in memory with an LRU.');
  await turn('b', 'Answer B1: cache on disk, bounded by size.');
  state = await h.until(s => parent(s)?.step === 'synthesize');
  assert.equal(parent(state).step, 'synthesize', h.log());
  assert.ok(parent(state).comparison.workers.every(w => w.status === 'done'));
  let c = await inbox('c');
  assert.ok(c.some(m => m.text.includes('Round 1 of at most 3') && m.text.includes('Answer A1') && m.text.includes('Answer B1')));
  // the coordinator asks for another round: a new child per participant, with the synthesis and the round before
  await turn('c', 'ANOTHER ROUND\nBoth bound the cache; settle memory versus disk.');
  state = await h.until(s => kids(s).length === 4 && queued(s));
  assert.equal(kids(state).length, 4, h.log());
  assert.equal(parent(state).step, 'workers'); assert.equal(parent(state).comparison.round, 2);
  assert.deepEqual(parent(state).comparison.rounds.map(r => [r.round, r.workers.map(w => w.status)]), [[1, ['done', 'done']]]);
  assert.ok(parent(state).comparison.rounds[0].workers.every(w => w.runId));
  assert.ok(parent(state).comparison.workers.every(w => w.status === 'running' && !w.result));
  assert.equal(kids(state).filter(r => r.comparisonRound === 2).length, 2);
  a = await inbox('a');
  const second = a.find(m => m.text.includes('round 2'));
  assert.ok(second, 'round 2 prompt');
  assert.ok(second.text.includes('settle memory versus disk') && second.text.includes('Answer B1') && second.text.includes('Answer A1') && !second.text.includes('first round'));
  // a restart in the middle of a round keeps its children and starts no duplicates
  await h.stop(); h = await startHub({ home });
  await turn('a', 'Answer A2: memory, with a disk spill.');
  await turn('b', 'Answer B2: agreed, memory first.');
  state = await h.until(s => parent(s)?.step === 'synthesize');
  assert.equal(parent(state).step, 'synthesize', h.log());
  assert.equal(kids(state).length, 4);
  c = await inbox('c');
  assert.ok(c.some(m => m.text.includes('Round 2 of at most 3') && m.text.includes('Answer A2') && m.text.includes('Answer B2')));
  await turn('c', 'CONVERGED\nMemory first with a disk spill.');
  state = await h.until(s => parent(s)?.step === 'plan');
  assert.equal(parent(state).step, 'plan', h.log());
  c = await inbox('c');
  assert.ok(c.some(m => m.text.includes('Write the implementation plan') && m.text.includes('Memory first with a disk spill') && m.text.includes('Answer A2')));
  await turn('c', 'Plan:\n```json\n' + JSON.stringify(plan('Cache plan')) + '\n```');
  state = await h.until(s => parent(s)?.status === 'done');
  assert.equal(parent(state).status, 'done', h.log()); assert.equal(parent(state).step, 'done');
  assert.equal(parent(state).artifacts.plan?.value?.title, 'Cache plan');
  assert.equal(kids(state).length, 4);
});

test('the rounds bound is enforced through the param’s min: 0 is refused before roles are reserved, empty values use the default', async t => {
  const h = await startHub(); t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true }); });
  for (const sid of ['c', 'a', 'b']) await h.hook('claude', sid, 'SessionStart');
  const request = { flowId: 'brainstorm', bindings: { coordinator: 'claude:c', worker1: 'claude:a', worker2: 'claude:b' }, workers: [{}, {}] };
  for (const rounds of [0, '0', -1, 'invalid', true, [], [1]]) {
    const r = await h.api('/api/runs', { ...request, params: { task: 'Bounded discussion', rounds } });
    assert.equal(r.status, 400, JSON.stringify({ rounds, response: r.body })); assert.match(r.body.error, /param rounds must be (at least 1|a non-negative number)/);
  }
  // A default below the bound is refused when the flow is saved, since an empty field would start an unbounded run.
  const invalidDefault = structuredClone(brainstorm); invalidDefault.id = 'invalid-round-default'; invalidDefault.params.rounds.default = 0;
  const saved = await h.api(`/api/flows/${invalidDefault.id}`, invalidDefault, 'PUT');
  assert.equal(saved.status, 400); assert.match(saved.body.error, /param rounds: the default 0 is outside min\/max/);
  const state = (await h.api('/api/state')).body;
  assert.equal(state.runs.length, 0); assert.ok(state.sessions.every(s => !s.run && !s.pendingCount));
  for (const rounds of [undefined, null, '', 1, '2']) {
    const r = await h.api('/api/runs', { ...request, params: { task: 'Bounded discussion', rounds } });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.params.rounds, rounds == null || rounds === '' ? 3 : Number(rounds));
    assert.equal((await h.api(`/api/runs/${r.body.id}/stop`, {})).status, 200);
  }
});

test('the rounds limit sends the coordinator to the plan even when it asks for another round', async t => {
  const h = await startHub(); t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true }); });
  for (const sid of ['c','a','b']) await h.hook('claude', sid, 'SessionStart');
  const turn = async (sid, text) => { await h.hook('claude', sid, 'UserPromptSubmit', { prompt: 'go' }); return h.hook('claude', sid, 'Stop', { last_assistant_message: text }); };
  const started = await h.api('/api/runs', { flowId: 'brainstorm', bindings: { coordinator: 'claude:c', worker1: 'claude:a', worker2: 'claude:b' }, params: { task: 'Pick a queue', rounds: 1 }, workers: [{}, {}] });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const id = started.body.id;
  await turn('c', 'Brief');
  await h.until(s => s.runs.filter(r => r.parentRunId === id).length === 2 && ['claude:a', 'claude:b'].every(x => s.sessions.find(ss => ss.id === x)?.pendingCount > 0));
  await turn('a', 'Redis'); await turn('b', 'SQS');
  let state = await h.until(s => s.runs.find(r => r.id === id)?.step === 'synthesize');
  assert.equal(state.runs.find(r => r.id === id).step, 'synthesize', h.log());
  await turn('c', 'ANOTHER ROUND\nCompare costs.');
  state = await h.until(s => s.runs.find(r => r.id === id)?.step === 'plan');
  const run = state.runs.find(r => r.id === id);
  assert.equal(run.step, 'plan', h.log());
  assert.equal(run.comparison.round, 1);
  assert.equal(state.runs.filter(r => r.parentRunId === id).length, 2);
  assert.ok(run.history.some(x => x.route?.by === 'exhausted'), JSON.stringify(run.history.filter(x => x.event === 'routed')));
});

test('worker prompts keep template syntax that a label, an instruction or the brief contains', async t => {
  const h = await startHub(); t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true }); });
  for (const sid of ['c', 'a', 'b']) await h.hook('claude', sid, 'SessionStart');
  const instructions = 'Prefer {{#if fast}}speed{{/if}} over {{size}}';
  const started = await h.api('/api/runs', { flowId: base.id, bindings: { coordinator: 'claude:c', worker1: 'claude:a', worker2: 'claude:b' }, params: { task: 'Compare {{mustache}} engines' }, workers: [{ label: 'Option {{a}}', instructions }, {}] });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const brief = 'Shared brief: keep {{run.id}} and {{#if x}}this{{/if}} as written.';
  await h.hook('claude', 'c', 'UserPromptSubmit', { prompt: 'continue' }); await h.hook('claude', 'c', 'Stop', { last_assistant_message: brief });
  await h.until(s => s.runs.filter(r => r.parentRunId === started.body.id).length === 2 && s.sessions.find(x => x.id === 'claude:a')?.pendingCount > 0);
  const prompt = (await h.api('/api/sessions/claude:a')).body.outbox.map(m => m.text).find(text => text.includes('Shared brief')) || '';
  for (const part of ['You are Option {{a}}, an independent researcher', 'Compare {{mustache}} engines', brief, instructions]) assert.ok(prompt.includes(part), `${part}: ${prompt}`);
});
