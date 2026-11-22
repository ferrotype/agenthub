import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Db, MIGRATION_SQL, SCHEMA_VERSION } from '../../server/core/db.mjs';
import { Usage, usageEvent, estimateCost } from '../../server/core/usage.mjs';

const tokenLine = (timestamp, input, cached, output, reasoning = 0) => ({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning } } } });
const claudeLine = (id, timestamp, output) => ({ type:'assistant', timestamp, message:{ id, model:'test-model', usage:{ input_tokens:20,cache_read_input_tokens:50,cache_creation_input_tokens:10,output_tokens:output } } });

test('Codex cumulative counters include cached input and reasoning only once', () => {
  const state = {};
  usageEvent('codex', { type:'turn_context',payload:{model:'test-model',turn_id:'one'} }, state);
  const a = usageEvent('codex', tokenLine('2026-10-30T00:00:00Z',100,60,40,20), state);
  assert.deepEqual([a.input,a.cacheRead,a.output,a.reasoning],[40,60,40,20]);
  assert.equal(usageEvent('codex', tokenLine('2026-10-30T00:00:01Z',100,60,40,20), state),null);
  const b = usageEvent('codex', tokenLine('2026-10-30T00:00:02Z',150,80,70,30), state);
  assert.deepEqual([b.input,b.cacheRead,b.output,b.reasoning],[30,20,30,10]);
  assert.ok(Math.abs(estimateCost(a,{input:1,cacheRead:.1,output:2,cacheWrite:1})-.000126)<1e-12);
  assert.equal(estimateCost(a,null),null);
});

test('fork baseline and counter reset gaps are disclosed instead of charging inherited history', () => {
  const state = {};
  usageEvent('codex',{type:'session_meta',payload:{forked_from_id:'parent'}},state);
  assert.equal(usageEvent('codex',tokenLine('2026-10-30T00:00:00Z',1000,500,100),state),null);
  assert.equal(state.partial,true);
  const a=usageEvent('codex',tokenLine('2026-10-30T00:00:02Z',1100,580,150),state);
  assert.equal(a.input+a.cacheRead+a.output,150);
  assert.equal(usageEvent('codex',tokenLine('2026-10-30T00:00:03Z',1,0,1),state),null);
});

test('usage persists, replaces streamed Claude samples, survives replay and keeps run portions separate', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'usage-'));
  const file=path.join(dir,'claude.jsonl');
  let db=new Db(path.join(dir,'state.db'));
  t.after(()=>{ db.db.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  const sid='claude:one'; const session={id:sid,agent:'claude',transcriptPath:file};
  const run={id:'run1',flowId:'test',flow:{id:'test',roles:{worker:{label:'Worker'}}},bindings:{worker:sid},status:'running',createdAt:Date.parse('2026-10-30T00:01:00Z'),history:[]};
  db.saveRun(run); db.bind(run.id,'worker',sid,{at:run.createdAt});
  const make=()=>new Usage({db,sessions:{[sid]:session},runs:{run1:run}},{rates:()=>({input:1,output:2,cacheRead:.1,cacheWrite:1})});
  let u=make();
  const lines=[claudeLine('before','2026-10-30T00:00:00Z',2),claudeLine('during','2026-10-30T00:01:05Z',3)];
  fs.writeFileSync(file,lines.map(JSON.stringify).join('\n')+'\n');
  u.collect(session);
  assert.equal(u.session(sid).total,165);
  assert.equal(u.run(run).total,83);
  fs.appendFileSync(file,JSON.stringify(claudeLine('during','2026-10-30T00:01:05Z',13))+'\n');
  u.collect(session);
  assert.equal(u.session(sid).total,175); assert.equal(u.run(run).total,93);
  db.db.close(); db=new Db(path.join(dir,'state.db')); u=make(); u.collect(session);
  assert.equal(u.session(sid).total,175);
  fs.writeFileSync(file,lines.map(JSON.stringify).join('\n')+'\n'+JSON.stringify(claudeLine('during','2026-10-30T00:01:05Z',13))+'\n');
  u.collect(session); assert.equal(u.session(sid).total,175);
  assert.ok(u.session(sid).estimatedCost>0);
});

test('unknown models and absent transcripts are unavailable, never a free session', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'usage-')); const db=new Db(path.join(dir,'state.db'));
  t.after(()=>{db.db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const u=new Usage({db,sessions:{},runs:{}});
  assert.equal(u.session('missing').coverage,'unavailable'); assert.equal(u.session('missing').estimatedCost,null);
  u.record('claude:unknown','claude',{...usageEvent('claude',claudeLine('one','2026-10-30T00:01:05Z',3),{}),model:'unknown-model'});
  assert.equal(u.session('claude:unknown').total,83); assert.equal(u.session('claude:unknown').estimatedCost,null);
});

test('new rates price archived session and run usage without reading transcripts or overwriting stored costs', t => {
  const db = new Db(':memory:');
  t.after(() => db.close());
  const codex = 'codex:worker';
  const claude = 'claude:worker';
  const run = { id: 'r', flowId: 'test', flow: { roles: { a: { label: 'A' }, b: { label: 'B' } } }, bindings: { a: codex, b: claude }, status: 'done', createdAt: 1 };
  const usage = new Usage({ db, sessions: {}, runs: { r: run } });
  const insert = db.db.prepare('INSERT INTO usage_events (session_id,event_key,ts,model,run_id,role,data) VALUES (?,?,?,?,?,?,?)');
  const seed = (sid, key, role, event) => insert.run(sid, key, 2, event.model, run.id, role, JSON.stringify(event));
  const codexEvent = { model: 'openai-codex/gpt-6.2-sol', source: 'codex transcript', input: 40_000, cacheRead: 160_000, cacheWrite: 0, output: 20_000, reasoning: 10_000 };
  seed(codex, 'unpriced', 'a', { ...codexEvent, cost: null }); // even a combined delta is below the context threshold
  seed(codex, 'priced', 'a', { ...codexEvent, cost: 0.80 });
  seed(claude, 'fable', 'b', { model: 'claude-fable-5-2', source: 'claude transcript', input: 1_000, cacheRead: 100_000, cacheWrite: 3_000, cacheWrite1h: 2_000, output: 10_000, cost: null });

  assert.ok(Math.abs(usage.session(codex).estimatedCost - 1.096) < 1e-12);
  assert.ok(Math.abs(usage.session(claude).estimatedCost - 0.47) < 1e-12);
  assert.ok(Math.abs(usage.run(run).estimatedCost - 1.566) < 1e-12);
  assert.equal(usage.run(run).unpricedEvents, 0);
  assert.equal(usage.run(run).total, 554_000);
  assert.equal(usage.rows(codex).find(r => r.cost === null).cost, null, 'recovery leaves the archived row intact');
  const largeRequest = { ...codexEvent, model: 'gpt-6.2-astra', cacheRead: 260_000, requestUsage: {} };
  assert.ok(Math.abs(usage.totals([largeRequest]).estimatedCost - 2.048) < 1e-12);
  assert.equal(usage.totals([{ ...largeRequest, requestUsage: null }]).estimatedCost, null);
});


test('run usage counts a session once across roles and retains replaced sessions', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'));
  const db = new Db(path.join(dir, 'state.db'));
  t.after(() => { db.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const run = { id: 'r', flowId: 'test', flow: { roles: { a: {label:'A'}, b:{label:'B'} } }, bindings: { a:'claude:one', b:'claude:one' }, status:'running', createdAt:1, history:[] };
  db.saveRun(run); db.bind('r', 'a', 'claude:one', {at:1}); db.bind('r', 'b', 'claude:one', {at:2});
  const u = new Usage({db, sessions:{}, runs:{r:run}});
  u.record('claude:one', 'claude', usageEvent('claude', claudeLine('msg', '2026-10-30T00:00:00Z', 3), {}));
  assert.equal(u.run(run).total, 83);
  assert.equal(u.run(run).sessions.reduce((n,s) => n+s.usage.total, 0), 83);
  run.bindings = { a:'claude:two', b:'claude:three' };
  assert.equal(u.run(run).total, 83, 'a replaced session remains in the run total');
  assert.equal(u.run(run).sessions.find(s => s.sessionId === 'claude:one').usage.total, 83);
});

test('version 8 upgrades transactionally with usage storage and existing data intact', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-upgrade-'));
  const file = path.join(dir, 'state.db');
  const old = new DatabaseSync(file);
  old.exec('BEGIN');
  for (const sql of MIGRATION_SQL.slice(0,8)) old.exec(sql);
  old.exec("INSERT INTO meta (key,value) VALUES ('usage-test','retained'); PRAGMA user_version = 8; COMMIT;");
  old.close();
  const db = new Db(file);
  t.after(() => { db.db.close(); fs.rmSync(dir, { recursive:true, force:true }); });
  assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  assert.equal(db.db.prepare("SELECT value FROM meta WHERE key='usage-test'").get().value, 'retained');
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM usage_events').get().n, 0);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM usage_cursors').get().n, 0);
});


test('cost estimates use cache lifetime and context tiers, and leave cumulative tier ambiguity unknown', () => {
  const line = claudeLine('long-cache', '2026-10-30T00:00:00Z', 3);
  line.message.usage.cache_creation = {ephemeral_1h_input_tokens:10};
  const ev = usageEvent('claude',line,{});
  const rates = {input:1,output:2,cacheRead:.1,cacheWrite:1.25};
  assert.ok(Math.abs(estimateCost(ev,rates) - .000051) < 1e-12);
  const tiered = {...rates,tiers:[{inputTokensAbove:60,input:2,output:4,cacheRead:.2,cacheWrite:2.5}]};
  assert.ok(Math.abs(estimateCost(ev,tiered) - .000102) < 1e-12);
  assert.equal(estimateCost({...ev,source:'codex transcript'},tiered),null);
});


test('zero-token Claude synthetic events do not make priced session usage unavailable', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'usage-synthetic-')); const db = new Db(path.join(dir,'state.db'));
  t.after(() => { db.db.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  const u = new Usage({db,sessions:{},runs:{}},{rates:(agent,model) => model === '<synthetic>' ? null : {input:1,output:2,cacheRead:.1,cacheWrite:1}});
  u.record('claude:one','claude',usageEvent('claude',claudeLine('paid','2026-10-30T00:00:00Z',3),{}));
  const before = u.session('claude:one').estimatedCost;
  const line = {type:'assistant',timestamp:'2026-10-30T00:00:01Z',message:{id:'error',model:'<synthetic>',usage:{input_tokens:0,output_tokens:0}}};
  const event = usageEvent('claude',line,{});
  assert.equal(estimateCost(event,null),0);
  u.record('claude:one','claude',event);
  assert.equal(u.session('claude:one').estimatedCost,before);
  assert.equal(u.session('claude:one').unpricedEvents,0);
  assert.equal(u.totals([{...event,cost:null},{...event,input:1,cost:.036}]).estimatedCost,.036,'previously stored zero samples also do not poison totals');
});

test('Codex tier pricing uses a matching last request, not a delta spanning several requests', () => {
  const state = {};
  const rates = {input:1,cacheRead:.1,cacheWrite:1,output:2,tiers:[{inputTokensAbove:100,input:2,cacheRead:.2,output:4}]};
  const a = tokenLine('2026-10-30T00:00:00Z',100,60,40,20);
  a.payload.info.last_token_usage = {...a.payload.info.total_token_usage};
  const first = usageEvent('codex',a,state);
  assert.deepEqual(first.requestUsage,a.payload.info.last_token_usage);
  assert.ok(Math.abs(estimateCost(first,rates)-.000126)<1e-12,'at the threshold uses base rates');
  const b = tokenLine('2026-10-30T00:00:01Z',220,140,100,50);
  b.payload.info.last_token_usage = {input_tokens:120,cached_input_tokens:80,output_tokens:60,reasoning_output_tokens:30};
  assert.ok(Math.abs(estimateCost(usageEvent('codex',b,state),rates)-.000336)<1e-12,'above the threshold uses the request tier');
  const c = tokenLine('2026-10-30T00:00:02Z',420,220,200,80);
  c.payload.info.last_token_usage = {input_tokens:80,cached_input_tokens:20,output_tokens:40,reasoning_output_tokens:10};
  const multi = usageEvent('codex',c,state);
  assert.equal(multi.requestUsage,null); assert.equal(estimateCost(multi,rates),null);
  const reset = tokenLine('2026-10-30T00:00:03Z',20,10,10,2);
  reset.payload.info.last_token_usage = {...reset.payload.info.total_token_usage};
  assert.ok(estimateCost(usageEvent('codex',reset,state),rates)>0); assert.equal(state.partial,true);
});

test('usage polling rotates through all active workers and does not broadcast finished runs', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'usage-poll-')); const db = new Db(path.join(dir,'state.db'));
  t.after(() => { db.db.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  const sessions = Object.fromEntries(Array.from({length:100},(_,i) => [`old${i}`,{id:`old${i}`,transcriptPath:'old.jsonl'}]));
  const bindings = {};
  for (let i=0;i<13;i++) { bindings['role'+i]='live'+i; sessions['live'+i]={id:'live'+i,transcriptPath:'live.jsonl'}; }
  sessions.helper = {id:'helper',helper:true,transcriptPath:'helper.jsonl'};
  const touched = []; const collected = new Set();
  const hub = {db,sessions,runs:{active:{id:'active',status:'running',bindings},old:{id:'old',status:'done',bindings}},flows:{touch:r => touched.push(r.id)}};
  const u = new Usage(hub);
  u.collect = s => { collected.add(s.id); return true; };
  for(let i=0;i<4;i++) u.tick();
  assert.ok(Object.values(bindings).every(id => collected.has(id)), 'every live role gets a foreground pass in four ticks');
  assert.ok([...collected].some(id => id.startsWith('old')),'historical backfill still progresses');
  assert.ok(!collected.has('helper'));
  assert.deepEqual(touched,['active','active','active','active']);
  assert.equal(u.session('live0').scope,'direct-session');
  assert.match(u.session('live0').scopeLabel,/excludes subagents/);
});
