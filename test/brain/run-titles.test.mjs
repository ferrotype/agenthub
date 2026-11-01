import { startCodeHub as startHub } from '../code-fixture.mjs';
// Run titles (server/run-titles.mjs): every run starts with a deterministic fallback, the hub's LLM
// (a canned fake here) names it once in the background, the owner can rename it at any time with a
// revision check, and a manual title is never overwritten by a generation, a summary or a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sleep } from '../helpers.mjs';
import { RunTitles, cleanTitle, initialTitle } from '../../server/brain/run-titles.mjs';
import { normalizeTitle, fallbackTitle, clipWords, TITLE_MAX } from '../../ui/lib/task.js';

const TASK = 'Add an audit log for admin actions.\n\n## Scope\n\n- Record who, what and when for every admin endpoint.\n- Keep entries for 400 days.';
const LONG_TASK = `${TASK}\n\n${'Entries are append-only and never edited. '.repeat(8)}`;
const FLOW_NAME = 'Implement → review loop';

function fakeLlm(dir) {
  const file = path.join(dir, 'fake-llm.json');
  const log = path.join(dir, 'fake-llm.log');
  const write = (rules) => fs.writeFileSync(file, JSON.stringify({ log, rules, default: 'ok' }));
  const title = (rule) => ({ match: '^Name a multi-agent coding run', ...rule });
  write([title({ reply: 'Title: "Add admin audit log."' })]);
  const all = () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { file, calls: () => all().filter((c) => c.purpose === 'title'), summaryCalls: () => all().filter((c) => c.purpose !== 'title'), set: (rule, extra = []) => write([title(rule), ...extra]) };
}
const waitFor = async (pred, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await pred(); if (v) return v; await sleep(60); } return pred(); };

async function newRun(H, tag, params) {
  await H.hook('claude', `${tag}i`, 'SessionStart', { source: 'startup' });
  await H.hook('codex', `${tag}r`, 'SessionStart', { source: 'startup' });
  const r = await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${tag}i`, reviewer: `codex:${tag}r` }, params });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const titleOf = async (H, id) => (await H.api(`/api/runs/${id}`)).body.title;
const rename = (H, id, body) => H.api(`/api/runs/${id}/title`, body);

test('pure helpers: normalizeTitle, fallbackTitle, clipWords, cleanTitle, initialTitle', () => {
  assert.deepEqual(normalizeTitle('  Fix   the\tthing \n'), { text: 'Fix the thing', error: null });
  assert.match(normalizeTitle('').error, /empty/);
  assert.match(normalizeTitle('   ').error, /empty/);
  assert.match(normalizeTitle('bell\u0007').error, /control/);
  assert.equal(normalizeTitle('é'.repeat(TITLE_MAX)).error, null, 'code points, not UTF-16 units or bytes');
  assert.match(normalizeTitle('é'.repeat(TITLE_MAX + 1)).error, /at most 120/);
  assert.equal(fallbackTitle({ task: TASK, flowName: FLOW_NAME, id: 'ab12cd' }), 'Add an audit log for admin actions.');
  assert.equal(fallbackTitle({ task: '\n\n## Heading only\nbody', id: 'x' }), 'Heading only');
  assert.equal(fallbackTitle({ task: '```sh\nnpm test\n```\nThen fix it', id: 'x' }), 'npm test', 'fence lines are skipped, their content is not');
  assert.equal(fallbackTitle({ task: '', flowName: FLOW_NAME, id: 'ab12cd' }), 'Implement → review loop ab12cd');
  assert.equal(fallbackTitle({ task: null, flowName: '', id: 'ab12cd' }), 'Run ab12cd');
  const long = fallbackTitle({ task: 'word '.repeat(40), id: 'x' });
  assert.ok(long.endsWith('…') && [...long].length <= 72, long);
  assert.equal(clipWords('short', 10), 'short');
  assert.equal(clipWords('one two three four', 10), 'one two…');
  assert.equal(cleanTitle('Title: "Redesign HUDL donation page."'), 'Redesign HUDL donation page');
  assert.equal(cleanTitle('**Fix flaky retries**\nSecond line ignored'), 'Fix flaky retries');
  assert.equal(cleanTitle('`Add audit log`'), 'Add audit log');
  assert.equal(cleanTitle(''), null); assert.equal(cleanTitle('""'), null); assert.equal(cleanTitle(null), null);
  assert.ok([...cleanTitle(`${'word '.repeat(60)}`)].length <= TITLE_MAX);
  const t = initialTitle({ id: 'r9', params: { task: TASK } }, FLOW_NAME, 5);
  assert.deepEqual(t, { text: 'Add an audit log for admin actions.', source: 'fallback', rev: 1, updatedAt: 5 });
});

test('real hub: a new run answers with a fallback title at once, is named once in the background (a short task too), reads and a restart reuse it; flow name and id stay', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-titles-'));
  const llm = fakeLlm(dir);
  let H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  const home = H.tmp;
  let id;
  try {
    const run = await newRun(H, 'a', { task: TASK, testCommand: 'npm test -- --grep "audit log"', maxRounds: 0, postToGithub: false });
    id = run.id;
    assert.equal(run.title.text, 'Add an audit log for admin actions.', 'the fallback is in the first reply');
    assert.equal(run.title.source, 'fallback');
    assert.equal(run.title.rev, 1);
    assert.ok(Number.isInteger(run.title.updatedAt));
    assert.equal(run.title.generation?.status, 'pending', 'queued as the run starts');
    assert.equal(run.taskSummary.status, 'short', 'too short for a task summary, but not for a title');
    const named = await waitFor(async () => { const t = await titleOf(H, id); return t.source === 'generated' && t; });
    assert.equal(named.text, 'Add admin audit log', 'prefix, quotes and trailing period stripped');
    assert.equal(named.rev, 2);
    assert.deepEqual({ status: named.generation.status, attempts: named.generation.attempts, model: named.generation.model }, { status: 'done', attempts: 1, model: 'test/fake-llm' });
    assert.match(named.generation.inputKey, /^[0-9a-f]{24}$/);
    assert.equal(llm.calls().length, 1);
    const prompt = llm.calls()[0].prompt;
    assert.ok(prompt.includes(TASK), 'the model saw the whole task');
    assert.ok(prompt.includes(`Flow: ${FLOW_NAME}`), 'and the flow name');
    assert.ok(!prompt.includes('audit log"'), 'but not the test command');
    // Reads never generate; the listing carries the same title; the flow is untouched.
    for (let i = 0; i < 3; i++) { await H.api('/api/state'); await H.api('/api/runs'); await H.api(`/api/runs/${id}`); }
    await sleep(200);
    assert.equal(llm.calls().length, 1, 'no new call');
    const listed = (await H.api('/api/state')).body.runs.find((r) => r.id === id);
    assert.equal(listed.title.text, 'Add admin audit log');
    assert.equal(listed.flowId, 'implement-review');
    assert.equal((await H.api(`/api/runs/${id}`)).body.flow.name, FLOW_NAME);
    // An explicit request names it again (not by hand yet): a new revision, attempts add up.
    llm.set({ reply: 'Audit admin actions durably' });
    const g = await H.api(`/api/runs/${id}/title/generate`, {});
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.equal(g.body.title.generation.status, 'pending');
    const again = await waitFor(async () => { const t = await titleOf(H, id); return t.text === 'Audit admin actions durably' && t; });
    assert.equal(again.rev, 3); assert.equal(again.generation.attempts, 2); assert.equal(llm.calls().length, 2);
  } finally { await H.stop(); }
  H = await startHub({ home, env: { AGENTHUB_TEST_LLM: llm.file } });
  try {
    await sleep(300);
    const t = await titleOf(H, id);
    assert.equal(t.text, 'Audit admin actions durably', 'persisted with the run');
    assert.equal(t.source, 'generated'); assert.equal(t.rev, 3);
    assert.equal(t.generation.status, 'done', 'no pending state survives a restart');
    assert.equal(llm.calls().length, 2, 'nothing generated at startup');
  } finally { await H.stop(); }
});

test('real hub: rename validates, needs the revision, conflicts honestly, wins over a generation in flight, and survives summary retries and restarts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-titles-'));
  const llm = fakeLlm(dir);
  llm.set({ reply: 'Slow generated title', delayMs: 900 }, [{ match: '^Summarize the task', reply: 'A summary.' }]);
  let H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  const home = H.tmp;
  let id;
  try {
    const run = await newRun(H, 'm', { task: LONG_TASK });
    id = run.id;
    assert.equal(run.title.rev, 1);
    // Validation and the revision guard.
    for (const [body, re] of [[{ title: 'No rev' }, /rev .*required/], [{ title: '', rev: 1 }, /empty/], [{ title: '   ', rev: 1 }, /empty/], [{ title: 'bell\u0007', rev: 1 }, /control/], [{ title: 'x'.repeat(121), rev: 1 }, /at most 120/]]) {
      const r = await rename(H, id, body);
      assert.equal(r.status, 400, JSON.stringify([body, r.body]));
      assert.match(r.body.error, re);
    }
    assert.equal((await rename(H, 'nope', { title: 'x', rev: 1 })).status, 404);
    const stale = await rename(H, id, { title: 'Other', rev: 7 });
    assert.equal(stale.status, 409);
    assert.match(stale.body.error, /changed meanwhile/);
    assert.equal(stale.body.title.rev, 1, 'the current title comes with the conflict');
    // Rename while the generation is still running: the manual title wins and the result is dropped.
    const ok = await rename(H, id, { title: '  Audit   log  ', rev: 1 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual({ text: ok.body.title.text, source: ok.body.title.source, rev: ok.body.title.rev }, { text: 'Audit log', source: 'manual', rev: 2 });
    assert.ok(Number.isInteger(ok.body.title.updatedAt));
    assert.equal(ok.body.title.generation, undefined, 'no pending generation on a manual title');
    const full = (await H.api(`/api/runs/${id}`)).body;
    assert.ok(full.history.some((h) => h.event === 'renamed' && /Title set to “Audit log” by the owner \(was “Add an audit log for admin actions\.”\)/.test(h.note)), 'recorded in the run history');
    await waitFor(() => llm.calls().length === 1);
    assert.ok(await waitFor(() => /title of run \w+: result dropped/.test(H.log()), 5000), H.log());
    assert.equal((await titleOf(H, id)).text, 'Audit log', 'the late generation did not overwrite the manual title');
    // Two owners: the second save with the old revision conflicts, then replaces with the new one.
    const second = await rename(H, id, { title: 'Second owner', rev: 1 });
    assert.equal(second.status, 409); assert.equal(second.body.title.text, 'Audit log'); assert.equal(second.body.title.rev, 2);
    const retry = await rename(H, id, { title: 'Second owner', rev: 2 });
    assert.equal(retry.status, 200); assert.equal(retry.body.title.rev, 3);
    // A manual title is not regenerated, by request or by a task summary retry.
    const gen = await H.api(`/api/runs/${id}/title/generate`, {});
    assert.equal(gen.status, 409); assert.match(gen.body.error, /named by hand/);
    await waitFor(async () => (await H.api(`/api/runs/${id}`)).body.taskSummary.status === 'done');
    await H.api(`/api/runs/${id}/task-summary`, { retry: true });
    await waitFor(async () => (await H.api(`/api/runs/${id}`)).body.taskSummary.attempts === 2);
    assert.equal((await titleOf(H, id)).text, 'Second owner');
    assert.equal(llm.calls().length, 1, 'one title call in all');
    // A finished run can still be renamed without changing its outcome.
    await H.api(`/api/runs/${id}/stop`, {});
    const done = await rename(H, id, { title: 'Named after the end', rev: 3 });
    assert.equal(done.status, 200);
    const after = (await H.api(`/api/runs/${id}`)).body;
    assert.equal(after.status, 'stopped'); assert.equal(after.outcome, 'stopped'); assert.equal(after.title.text, 'Named after the end'); assert.equal(after.title.rev, 4);
  } finally { await H.stop(); }
  H = await startHub({ home, env: { AGENTHUB_TEST_LLM: llm.file } });
  try {
    await sleep(300);
    const t = await titleOf(H, id);
    assert.deepEqual({ text: t.text, source: t.source, rev: t.rev }, { text: 'Named after the end', source: 'manual', rev: 4 });
    assert.equal(llm.calls().length, 1, 'a restart generates nothing');
  } finally { await H.stop(); }
});

test('real hub: without an LLM the fallback stays (no error), renaming works and generate is refused; a run without a task falls back to the flow name and id', async () => {
  const H = await startHub(); // AGENTHUB_MODEL=faux/none
  try {
    const run = await newRun(H, 'o', { task: TASK });
    assert.deepEqual({ text: run.title.text, source: run.title.source, rev: run.title.rev, generation: run.title.generation }, { text: 'Add an audit log for admin actions.', source: 'fallback', rev: 1, generation: undefined });
    const g = await H.api(`/api/runs/${run.id}/title/generate`, {});
    assert.equal(g.status, 409); assert.match(g.body.error, /llm disabled/);
    const r = await rename(H, run.id, { title: 'By hand', rev: 1 });
    assert.equal(r.status, 200); assert.equal(r.body.title.source, 'manual');
    const blank = await newRun(H, 'b', { task: '', testCommand: 'npm run test:integration -- --grep "a long command that is not a task"' });
    assert.equal(blank.title.text, `${FLOW_NAME} ${blank.id}`);
    assert.equal(blank.title.source, 'fallback');
    const g2 = await H.api(`/api/runs/${blank.id}/title/generate`, {});
    assert.equal(g2.status, 409); assert.match(g2.body.error, /no task/);
  } finally { await H.stop(); }
});

test('real hub: a failed or unusable generation keeps the fallback, tries at most twice, records the error and is not retried by reads; an explicit generate asks again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-titles-'));
  const llm = fakeLlm(dir);
  llm.set({ error: 'model overloaded' });
  const H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  try {
    const run = await newRun(H, 'e', { task: TASK });
    const failed = await waitFor(async () => { const t = await titleOf(H, run.id); return t.generation?.status === 'error' && t; });
    assert.deepEqual({ text: failed.text, source: failed.source, rev: failed.rev, attempts: failed.generation.attempts }, { text: 'Add an audit log for admin actions.', source: 'fallback', rev: 1, attempts: 2 });
    assert.match(failed.generation.error, /model overloaded/);
    assert.equal(llm.calls().length, 2, 'bounded: two attempts, then it stops');
    for (let i = 0; i < 3; i++) { await H.api('/api/state'); await H.api(`/api/runs/${run.id}`); }
    await sleep(200);
    assert.equal(llm.calls().length, 2, 'reads never retry');
    llm.set({ reply: '""' }); // unusable content counts as a failed attempt too
    assert.equal((await H.api(`/api/runs/${run.id}/title/generate`, {})).status, 200);
    const unusable = await waitFor(async () => { const t = await titleOf(H, run.id); return t.generation?.attempts === 4 && t; });
    assert.equal(unusable.generation.status, 'error'); assert.match(unusable.generation.error, /no usable title/); assert.equal(unusable.source, 'fallback');
    llm.set({ reply: 'Good title at last' });
    assert.equal((await H.api(`/api/runs/${run.id}/title/generate`, {})).status, 200);
    const good = await waitFor(async () => { const t = await titleOf(H, run.id); return t.source === 'generated' && t; });
    assert.equal(good.text, 'Good title at last'); assert.equal(good.rev, 2); assert.equal(good.generation.attempts, 5); assert.equal(good.generation.error, undefined);
    // Switched off (restart without the LLM) with a stored error: the state is returned as it is, generate is refused.
  } finally { await H.stop(); }
});

test('real hub: a run recorded before titles existed shows a fallback (rev 0) with no model call on listing, open or restart, and can be named', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-titles-'));
  const llm = fakeLlm(dir);
  let H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  const home = H.tmp;
  let id;
  try {
    id = (await newRun(H, 'l', { task: TASK })).id;
    await waitFor(async () => (await titleOf(H, id)).source === 'generated');
  } finally { await H.stop(); }
  // A hub from before titles would have stored the run without one.
  const db = new DatabaseSync(path.join(home, 'hub', 'state.db'));
  try { assert.equal(db.prepare("UPDATE runs SET data = json_remove(data, '$.title') WHERE id = ?").run(id).changes, 1); } finally { db.close(); }
  H = await startHub({ home, env: { AGENTHUB_TEST_LLM: llm.file } });
  try {
    await sleep(300);
    const listed = (await H.api('/api/state')).body.runs.find((r) => r.id === id);
    assert.deepEqual(listed.title, { text: 'Add an audit log for admin actions.', source: 'fallback', rev: 0, updatedAt: null });
    assert.deepEqual(await titleOf(H, id), listed.title);
    await H.api(`/api/runs/${id}/task-summary`, {}); // opening a run asks for its summary, never for a title
    await sleep(300);
    assert.equal(llm.calls().length, 1, 'the one call from before; nothing for the legacy run');
    const r = await rename(H, id, { title: 'Legacy, named', rev: 0 });
    assert.equal(r.status, 200); assert.equal(r.body.title.rev, 1); assert.equal(r.body.title.source, 'manual');
    const g = await H.api(`/api/runs/${id}/title/generate`, {});
    assert.equal(g.status, 409);
  } finally { await H.stop(); }
});

test('real hub: a rename whose write cannot commit is refused (503) with the title and history unchanged; once the database is free it saves, and the commit outlives a hard kill', async () => {
  let H = await startHub();
  const home = H.tmp;
  const run = await newRun(H, 'w', { task: TASK });
  await sleep(400); // the run's own debounced flush has landed
  const lock = new DatabaseSync(path.join(home, 'hub', 'state.db'));
  lock.exec('PRAGMA busy_timeout = 100');
  lock.exec('BEGIN IMMEDIATE'); // holds the write lock: the hub's own write transaction gives up after its busy timeout
  try {
    const r = await rename(H, run.id, { title: 'Never written', rev: 1 });
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.match(r.body.error, /could not be saved/);
    const after = (await H.api(`/api/runs/${run.id}`)).body;
    assert.deepEqual({ text: after.title.text, rev: after.title.rev, source: after.title.source }, { text: 'Add an audit log for admin actions.', rev: 1, source: 'fallback' }, 'the in-memory title was put back');
    assert.ok(!after.history.some((h) => h.event === 'renamed'), 'no history entry for a rename that was not stored');
    assert.match(H.log(), /title not saved/);
  } finally { lock.exec('ROLLBACK'); lock.close(); }
  const ok = await rename(H, run.id, { title: 'Written now', rev: 1 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.title.rev, 2);
  // The reply came after the commit: not even a hard kill loses it.
  const gone = new Promise((resolve) => H.child.on('exit', resolve));
  H.child.kill('SIGKILL');
  await gone;
  H = await startHub({ home });
  try {
    const t = await titleOf(H, run.id);
    assert.deepEqual({ text: t.text, rev: t.rev, source: t.source }, { text: 'Written now', rev: 2, source: 'manual' });
    assert.ok((await H.api(`/api/runs/${run.id}`)).body.history.some((h) => h.event === 'renamed'));
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ queue mechanics (no hub process)
function stubHub() {
  const touched = []; const history = [];
  const hub = { runs: {}, sessions: {}, log: () => {}, save: () => {}, db: { tx: (fn) => fn(), saveRun: () => {} }, flows: { touch: (r) => touched.push(r.id), history: (r, e) => history.push([r.id, e]) } };
  return { hub, touched, history };
}
function controlledLlm() {
  const pending = [];
  return { enabled: true, modelSpec: 'stub/model', reason: 'stub', pending, ask: (prompt, opts) => new Promise((resolve, reject) => pending.push({ resolve, reject, prompt, opts })) };
}
const tick = () => new Promise((r) => setImmediate(r));
const stubRun = (id, task) => { const run = { id, flowId: 'f', flow: { name: 'Flow F' }, params: { task }, bindings: {}, history: [] }; run.title = initialTitle(run, 'Flow F'); return run; };

test('queue: one call at a time, bounded (a full queue is reported), deduplicated per run, tagged with its purpose', async () => {
  const { hub } = stubHub();
  const llm = controlledLlm();
  const rt = new RunTitles(hub, llm);
  for (let i = 0; i < 53; i++) hub.runs[`q${i}`] = stubRun(`q${i}`, `Task number ${i} for the queue`);
  const results = Object.values(hub.runs).map((r) => rt.enqueue(r));
  assert.deepEqual(results.slice(0, 50), Array(50).fill('queued'));
  assert.deepEqual(results.slice(50), ['full', 'full', 'full']);
  assert.equal(rt.enqueue(hub.runs.q0), 'queued', 'a second request joins the queued job');
  assert.equal(rt.stateFor(hub.runs.q0).generation.status, 'pending');
  assert.equal(rt.stateFor(hub.runs.q52).generation, undefined, 'a refused run is not pending');
  await tick();
  assert.equal(llm.pending.length, 1, 'one model call at a time');
  assert.equal(llm.pending[0].opts.purpose, 'title');
  llm.pending[0].resolve('First title');
  await tick(); await tick();
  assert.deepEqual({ text: hub.runs.q0.title.text, source: hub.runs.q0.title.source, rev: hub.runs.q0.title.rev }, { text: 'First title', source: 'generated', rev: 2 });
  assert.equal(llm.pending.length, 2, 'the next job starts');
});

test('queue: a rename during a job, a changed task or a replaced job drops the result; the attempts are bounded', async () => {
  const { hub, history } = stubHub();
  const llm = controlledLlm();
  const rt = new RunTitles(hub, llm);
  hub.runs.s1 = stubRun('s1', 'Rename me while naming');
  rt.enqueue(hub.runs.s1); await tick();
  assert.equal(llm.pending.length, 1);
  const r = rt.rename('s1', { title: 'By hand', rev: 1 });
  assert.equal(r.title.source, 'manual'); assert.equal(r.title.rev, 2);
  assert.equal(history.length, 1); assert.equal(history[0][1].event, 'renamed');
  llm.pending[0].resolve('Too late');
  await tick(); await tick();
  assert.equal(hub.runs.s1.title.text, 'By hand');
  assert.equal(rt.enqueue(hub.runs.s1), 'manual');
  // A changed task: the job's input key no longer matches.
  hub.runs.s2 = stubRun('s2', 'The first task text');
  rt.enqueue(hub.runs.s2); await tick();
  hub.runs.s2.params = { task: 'An edited task text' };
  llm.pending[1].resolve('Title of the old text');
  await tick(); await tick();
  assert.equal(hub.runs.s2.title.source, 'fallback', 'the stale result is not stored');
  // Failures: two attempts, then an error on the title, the text untouched.
  hub.runs.s3 = stubRun('s3', 'Fails twice');
  rt.enqueue(hub.runs.s3); await tick();
  llm.pending[2].reject(new Error('overloaded')); await tick(); await tick();
  assert.equal(llm.pending.length, 4, 'a second attempt');
  llm.pending[3].resolve('   '); await tick(); await tick();
  assert.equal(llm.pending.length, 4, 'no third attempt');
  assert.equal(hub.runs.s3.title.text, 'Fails twice');
  assert.deepEqual({ status: hub.runs.s3.title.generation.status, attempts: hub.runs.s3.title.generation.attempts }, { status: 'error', attempts: 2 });
  assert.match(hub.runs.s3.title.generation.error, /no usable title/);
  // Switched off while queued: nothing is written.
  hub.runs.s4 = stubRun('s4', 'Never called');
  rt.enqueue(hub.runs.s4); llm.enabled = false; await tick(); await tick();
  assert.equal(llm.pending.length, 4);
  assert.equal(hub.runs.s4.title.generation, undefined);
});
