import { startCodeHub as startHub } from '../code-fixture.mjs';
// Run task summaries (server/task-summaries.mjs): written by the hub's LLM (a canned fake here, so
// every call is deterministic and countable), kept with the run in SQLite, reused across reads and
// restarts, retried only when asked, never mixed up with stale jobs; the original task is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sleep } from '../helpers.mjs';
import { TaskSummaries } from '../../server/brain/task-summaries.mjs';
import { selectTask, paramLabel } from '../../ui/lib/task.js';

const TASK = 'Add an audit log for admin actions.\n\n## Scope\n\n- Record who, what and when for every admin endpoint.\n- Keep entries for 400 days.\n\n```sql\nCREATE TABLE audit (id bigserial primary key, actor text, action text, at timestamptz);\n```\n\n' + 'Entries are append-only and never edited. '.repeat(6);

function fakeLlm(dir) {
  const file = path.join(dir, 'fake-llm.json');
  const log = path.join(dir, 'fake-llm.log');
  const write = (rules) => fs.writeFileSync(file, JSON.stringify({ log, rules, default: 'ok' }));
  write([{ match: '^Summarize the task', reply: 'Task summary: Add an append-only audit log of admin actions kept 400 days.' }]);
  const calls = () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => /^Summarize the task/.test(c.prompt)); } catch { return []; } };
  return { file, calls, set: (rule) => write([{ match: '^Summarize the task', ...rule }]) };
}

const waitFor = async (pred, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await pred(); if (v) return v; await sleep(60); } return pred(); };

async function newRun(H, tag, params) {
  await H.hook('claude', `${tag}i`, 'SessionStart', { source: 'startup' });
  await H.hook('codex', `${tag}r`, 'SessionStart', { source: 'startup' });
  const r = await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${tag}i`, reviewer: `codex:${tag}r` }, params });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const summaryOf = async (H, id) => (await H.api(`/api/runs/${id}`)).body.taskSummary;

test('selector and labels: task-like keys only (never a long test command), the original text, empty tasks; short labels with full help', () => {
  assert.deepEqual(selectTask({ task: TASK, testCommand: 'x'.repeat(500) }), { key: 'task', text: TASK, empty: false });
  assert.equal(selectTask({ testCommand: 'npm run a very long command that is not a task at all' }), null);
  assert.deepEqual(selectTask({ task: '', testCommand: 'npm test -- something long enough' }), { key: 'task', text: '', empty: true });
  assert.deepEqual(selectTask({ goal: '  ', feature: 'Export CSV' }), { key: 'feature', text: 'Export CSV', empty: false });
  for (const k of ['task', 'goal', 'topic', 'feature', 'description', 'prompt', 'spec']) assert.equal(selectTask({ [k]: 'x\n\ny' })?.key, k);
  assert.equal(selectTask({ task: '  keep  \n spaces ' }).text, '  keep  \n spaces ', 'never trimmed');
  assert.deepEqual(paramLabel('testCommand', { label: "Shell check run in the implementer's tree after each of its turns (auto-detected from the repo when empty)" }), { short: 'Test command', help: "Shell check run in the implementer's tree after each of its turns (auto-detected from the repo when empty)", key: 'testCommand' });
  assert.deepEqual(paramLabel('maxRounds', { label: 'Max review rounds' }), { short: 'Max rounds', help: 'Max review rounds', key: 'maxRounds' });
  assert.equal(paramLabel('postToGithub', { label: 'Ask the reviewer to post the review on the PR (gh)' }).short, 'Post review');
  assert.deepEqual(paramLabel('someKey', { label: 'Short' }), { short: 'Short', help: '', key: 'someKey' });
  assert.equal(paramLabel('aVeryCustomKey', { label: 'A label that is much too long for a compact row' }).short, 'A very custom key');
});

test('real hub: a new run is summarized once in the background; reads, repeat requests and a restart reuse it; the original is unchanged', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-tasksum-'));
  const llm = fakeLlm(dir);
  let H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  const home = H.tmp;
  let id;
  try {
    const params = { task: TASK, testCommand: 'npm test -- --grep "audit log"', maxRounds: 0, postToGithub: false };
    const run = await newRun(H, 'a', params);
    id = run.id;
    assert.ok(['pending', 'done'].includes(run.taskSummary.status), run.taskSummary.status);
    const done = await waitFor(async () => { const s = await summaryOf(H, id); return s.status === 'done' && s; });
    assert.equal(done.text, 'Add an append-only audit log of admin actions kept 400 days.', 'the "Task summary:" prefix is stripped');
    assert.equal(done.model, 'test/fake-llm');
    assert.equal(done.field, 'task');
    assert.equal(done.sourceChars, TASK.length);
    assert.equal(done.attempts, 1);
    assert.ok(done.rev > 0);
    assert.equal(done.key, undefined, 'the cache key stays on the server');
    assert.equal(llm.calls().length, 1);
    assert.ok(llm.calls()[0].prompt.includes(TASK), 'the model saw the whole original task');
    assert.ok(!llm.calls()[0].prompt.includes('audit log"'), 'and not the test command');
    // Reads and repeat requests reuse it.
    for (let i = 0; i < 3; i++) { await H.api('/api/state'); await H.api(`/api/runs/${id}`); await H.api('/api/runs'); }
    const again = await H.api(`/api/runs/${id}/task-summary`, {});
    assert.equal(again.body.summary.status, 'done');
    await sleep(200);
    assert.equal(llm.calls().length, 1, 'no new model call');
    const full = (await H.api(`/api/runs/${id}`)).body;
    for (const [k, v] of Object.entries(params)) assert.deepEqual(full.params[k], v, `param ${k} unchanged, the task text included`); // flows may add defaults (humanReview)
  } finally { await H.stop(); }
  H = await startHub({ home, env: { AGENTHUB_TEST_LLM: llm.file } });
  try {
    const s = await summaryOf(H, id);
    assert.equal(s.status, 'done', 'persisted in SQLite with the run');
    assert.equal(s.text, 'Add an append-only audit log of admin actions kept 400 days.');
    await H.api(`/api/runs/${id}/task-summary`, {});
    await sleep(200);
    assert.equal(llm.calls().length, 1, 'not regenerated after a restart');
    // An explicit retry regenerates.
    llm.set({ reply: 'A new summary.' });
    const r = await H.api(`/api/runs/${id}/task-summary`, { retry: true });
    assert.equal(r.body.summary.status, 'pending');
    const s2 = await waitFor(async () => { const x = await summaryOf(H, id); return x.status === 'done' && x.text === 'A new summary.' && x; });
    assert.equal(s2.attempts, 2);
    assert.equal(llm.calls().length, 2);
  } finally { await H.stop(); }
});

test('real hub: with the LLM off after a restart, Regenerate is refused and the cached summary stays exactly as it was', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-tasksum-'));
  const llm = fakeLlm(dir);
  let H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  const home = H.tmp;
  let id, cached;
  try {
    id = (await newRun(H, 'o', { task: TASK })).id;
    cached = await waitFor(async () => { const s = await summaryOf(H, id); return s.status === 'done' && s; });
  } finally { await H.stop(); }
  H = await startHub({ home }); // AGENTHUB_MODEL=faux/none: no LLM
  try {
    const before = await summaryOf(H, id);
    assert.equal(before.status, 'done', 'a cached summary still shows without the LLM');
    const r = await H.api(`/api/runs/${id}/task-summary`, { retry: true });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /llm disabled/);
    await sleep(200);
    const after = await summaryOf(H, id);
    const pick = (x) => ({ status: x.status, text: x.text, attempts: x.attempts, ts: x.ts, rev: x.rev, model: x.model });
    assert.deepEqual(pick(after), pick(cached), 'unchanged: no error stored, attempts not counted');
    assert.equal((await H.api(`/api/runs/${id}/task-summary`, {})).body.summary.status, 'done', 'a plain request still returns it');
  } finally { await H.stop(); }
  H = await startHub({ home }); // and it survives a further restart unchanged
  try { assert.equal((await summaryOf(H, id)).text, cached.text); } finally { await H.stop(); }
});

test('real hub: an error is kept and shown, never retried by reads or plain requests, only by an explicit retry; duplicate requests share one job', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-tasksum-'));
  const llm = fakeLlm(dir);
  llm.set({ error: 'model overloaded' });
  const H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  try {
    const run = await newRun(H, 'e', { task: TASK });
    const err = await waitFor(async () => { const s = await summaryOf(H, run.id); return s.status === 'error' && s; });
    assert.match(err.error, /model overloaded/);
    assert.equal(llm.calls().length, 1);
    await H.api('/api/state'); await H.api(`/api/runs/${run.id}`);
    const plain = await H.api(`/api/runs/${run.id}/task-summary`, {});
    assert.equal(plain.body.summary.status, 'error', 'a plain request returns the stored error');
    await sleep(200);
    assert.equal(llm.calls().length, 1);
    // Retry, asked three times while the job runs: one job, one call.
    llm.set({ reply: 'Fixed summary.', delayMs: 600 });
    const replies = await Promise.all([1, 2, 3].map(() => H.api(`/api/runs/${run.id}/task-summary`, { retry: true })));
    for (const r of replies) assert.equal(r.body.summary.status, 'pending');
    const ok = await waitFor(async () => { const s = await summaryOf(H, run.id); return s.status === 'done' && s; });
    assert.equal(ok.text, 'Fixed summary.');
    assert.equal(ok.attempts, 2);
    assert.equal(llm.calls().length, 2, 'the duplicates shared one job');
  } finally { await H.stop(); }
});

test('real hub: a restart during a job forgets it honestly (not summarized, never stuck pending); the next request asks again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-tasksum-'));
  const llm = fakeLlm(dir);
  llm.set({ reply: 'Too late.', delayMs: 5000 });
  let H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  const home = H.tmp;
  let id;
  try {
    id = (await newRun(H, 'p', { task: TASK })).id;
    await waitFor(() => llm.calls().length === 1);
    assert.equal((await summaryOf(H, id)).status, 'pending');
  } finally { await H.stop(); }
  llm.set({ reply: 'After the restart.' });
  H = await startHub({ home, env: { AGENTHUB_TEST_LLM: llm.file } });
  try {
    assert.equal((await summaryOf(H, id)).status, 'none', 'no stale pending state survives a restart');
    await sleep(300);
    assert.equal(llm.calls().length, 1, 'nothing is generated at startup');
    assert.equal((await H.api(`/api/runs/${id}/task-summary`, {})).body.summary.status, 'pending');
    const s = await waitFor(async () => { const x = await summaryOf(H, id); return x.status === 'done' && x; });
    assert.equal(s.text, 'After the restart.');
  } finally { await H.stop(); }
});

test('real hub: short, empty and missing tasks are never sent to the model; without the LLM the state says so', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-tasksum-'));
  const llm = fakeLlm(dir);
  let H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  try {
    const short = await newRun(H, 's', { task: 'Fix the typo in the README.' });
    assert.equal(short.taskSummary.status, 'short');
    assert.equal((await H.api(`/api/runs/${short.id}/task-summary`, {})).status, 409);
    const blank = await newRun(H, 'b', { task: '', testCommand: 'npm run test:integration -- --runInBand --grep "a long command that is not a task"' });
    assert.equal(blank.taskSummary, undefined, 'an empty task has nothing to summarize; the test command is not a task');
    assert.equal((await H.api(`/api/runs/${blank.id}/task-summary`, {})).status, 409);
    await sleep(300);
    assert.equal(llm.calls().length, 0);
  } finally { await H.stop(); }
  H = await startHub(); // AGENTHUB_MODEL=faux/none: no LLM
  try {
    const run = await newRun(H, 'u', { task: TASK });
    assert.equal(run.taskSummary.status, 'unavailable');
    const r = await H.api(`/api/runs/${run.id}/task-summary`, { retry: true });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /llm disabled/);
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.params.task, TASK, 'the original is always there');
  } finally { await H.stop(); }
});

test('real hub: a run deleted while its job runs drops the result safely', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-tasksum-'));
  const llm = fakeLlm(dir);
  llm.set({ reply: 'Orphan.', delayMs: 700 });
  const H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  try {
    const run = await newRun(H, 'd', { task: TASK });
    await waitFor(() => llm.calls().length === 1);
    assert.equal((await H.api(`/api/runs/${run.id}/delete`, {})).status, 200);
    assert.ok(await waitFor(() => /task summary of run \w+: result dropped/.test(H.log())), H.log());
    assert.equal((await H.api(`/api/runs/${run.id}`)).status, 404);
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ queue mechanics (no hub process)
function stubHub() {
  const touched = [];
  const hub = { runs: {}, log: () => {}, save: () => {}, flows: { touch: (r) => touched.push(r.id) } };
  return { hub, touched };
}
function controlledLlm() {
  const pending = [];
  return { enabled: true, modelSpec: 'stub/model', reason: 'stub', pending, ask: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) };
}
const tick = () => new Promise((r) => setImmediate(r));

test('queue: bounded (one call at a time, a full queue answers deferred), deduplicated per run', async () => {
  const { hub } = stubHub();
  const llm = controlledLlm();
  const ts = new TaskSummaries(hub, llm);
  for (let i = 0; i < 53; i++) hub.runs[`q${i}`] = { id: `q${i}`, params: { task: `${TASK} #${i}` } };
  const states = [];
  for (let i = 0; i < 53; i++) states.push(ts.request(`q${i}`).summary.status);
  assert.equal(ts.request('q0').summary.status, 'pending', 'a second request joins the queued job');
  await tick();
  assert.equal(llm.pending.length, 1, 'one model call at a time');
  // All asked in one tick: 50 wait (the limit), the rest are told to ask again later; nothing is pretended queued.
  assert.deepEqual(states.slice(0, 50), Array(50).fill('pending'));
  assert.deepEqual(states.slice(50), ['deferred', 'deferred', 'deferred']);
  assert.equal(ts.stateFor(hub.runs.q52).status, 'none', 'a deferred run is not pending');
  llm.pending[0].resolve('First.');
  await tick(); await tick();
  assert.equal(hub.runs.q0.taskSummary.status, 'done');
  assert.equal(llm.pending.length, 2, 'the next job starts');
});

test('queue: a result for a task that changed meanwhile, or for a replaced job, is dropped; the newer job wins', async () => {
  const { hub } = stubHub();
  const llm = controlledLlm();
  const ts = new TaskSummaries(hub, llm);
  const run = { id: 's1', params: { task: TASK } };
  hub.runs.s1 = run;
  ts.request('s1');
  await tick();
  assert.equal(llm.pending.length, 1);
  run.params = { task: `${TASK} (edited)` }; // the source changed while the call ran
  assert.equal(ts.stateFor(run).status, 'none', 'the old job is not this task\'s pending summary');
  ts.request('s1'); // a job for the new text
  llm.pending[0].resolve('Summary of the OLD text.');
  await tick(); await tick();
  assert.equal(run.taskSummary, undefined, 'the stale result is not stored');
  assert.equal(ts.stateFor(run).status, 'pending');
  assert.equal(llm.pending.length, 2);
  llm.pending[1].resolve('Summary of the new text.');
  await tick(); await tick();
  assert.equal(ts.stateFor(run).status, 'done');
  assert.equal(ts.stateFor(run).text, 'Summary of the new text.');
  // A stored summary of other text never shows for the current text.
  run.params = { task: `${TASK} (edited again)` };
  assert.equal(ts.stateFor(run).status, 'none');
  assert.ok(ts.stateFor(run).rev >= 0);
});

test('queue: a failed regeneration keeps the previous summary (flagged), and every state carries the hub epoch', async () => {
  const { hub } = stubHub();
  hub.startedAt = 1234;
  const llm = controlledLlm();
  const ts = new TaskSummaries(hub, llm);
  const run = { id: 'g1', params: { task: TASK } };
  hub.runs.g1 = run;
  ts.request('g1'); await tick();
  llm.pending[0].resolve('The good summary.'); await tick(); await tick();
  const good = ts.stateFor(run);
  assert.equal(good.status, 'done'); assert.equal(good.epoch, 1234);
  assert.equal(ts.request('g1', { retry: true }).summary.status, 'pending');
  await tick();
  llm.pending[1].reject(new Error('overloaded')); await tick(); await tick();
  const kept = ts.stateFor(run);
  assert.equal(kept.status, 'done');
  assert.equal(kept.text, 'The good summary.');
  assert.match(kept.regenError, /overloaded/);
  assert.equal(kept.attempts, 2);
  assert.ok(kept.rev > good.rev);
  // Switched off while queued: nothing is written.
  ts.request('g1', { retry: true }); llm.enabled = false; await tick(); await tick();
  assert.equal(llm.pending.length, 2, 'no call');
  assert.equal(ts.stateFor(run).text, 'The good summary.');
});
