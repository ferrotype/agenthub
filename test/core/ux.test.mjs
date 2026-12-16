import { startCodeHub as startHub } from '../code-fixture.mjs';
// UX upgrade backend: run membership + repository identity for grouping, stable topics, observed vs
// requested models and the launch model list, run workspaces (shared / per-role worktrees), and hub
// summaries of run messages. The hub's LLM is a canned fake (AGENTHUB_TEST_LLM) so every reply and
// every call is deterministic and countable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sleep, makeRepo } from '../helpers.mjs';
import { Db } from '../../server/core/db.mjs';
import { observedModel } from '../../server/transport/models.mjs';
import { MessageSummaries } from '../../server/brain/summaries.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-uxbin-'));
for (const agent of ['claude', 'codex']) {
  const f = path.join(BIN, agent);
  fs.writeFileSync(f, `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, 'test', 'fake-agent.mjs')}" ${agent} "$@"\n`);
  fs.chmodSync(f, 0o755);
}
const PATH_ENV = { PATH: `${BIN}:/usr/bin:/bin`, AGENTHUB_HOLD_SECONDS: '30', AGENTHUB_LAUNCH_TIMEOUT_SECONDS: '30' };
const waitFor = async (pred, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await pred()) return true; await sleep(100); } return !!(await pred()); };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** A canned LLM: topic, summary, turn evaluation and rolling summary replies; every call is logged. */
function fakeLlm(dir, extra = []) {
  const file = path.join(dir, 'fake-llm.json');
  const log = path.join(dir, 'fake-llm.log');
  fs.writeFileSync(file, JSON.stringify({
    log,
    rules: [
      ...extra,
      { match: 'Name the topic', reply: '{"topic": "Rate limiter middleware"}' },
      { match: '^Summarize', reply: 'Hub summary: The agent added a token bucket limiter and its tests pass.' },
      { match: 'You evaluate one turn', reply: '{"gist": "worked", "state": "implementing", "needsHuman": false, "concern": null}' },
      { match: 'Maintain a rolling summary', reply: '{"headline": "Working on it", "summary": "s", "state": "implementing", "needsHuman": false, "openQuestions": []}' },
    ],
    default: 'A short digest.',
  }));
  const calls = (re) => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => !re || re.test(c.prompt)); } catch { return []; } };
  return { file, log, calls, set: (rules) => { const cfg = JSON.parse(fs.readFileSync(file, 'utf8')); cfg.rules = [...rules, ...cfg.rules]; fs.writeFileSync(file, JSON.stringify(cfg)); } };
}

/** Collect SSE events of one type. */
async function listen(base, type) {
  const got = []; const ctrl = new AbortController();
  const res = await fetch(`${base}/events`, { signal: ctrl.signal });
  (async () => {
    const dec = new TextDecoder(); let buf = '';
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = block.match(/^event: (.+)$/m)?.[1]; const data = block.match(/^data: (.+)$/m)?.[1];
          if (ev === type && data) got.push(JSON.parse(data));
        }
      }
    } catch { /* aborted */ }
  })();
  return { got, close: () => ctrl.abort() };
}

const longText = (tag, n = 900) => `${tag} ${'The limiter keeps a token bucket per API key in Redis and answers 429 with Retry-After. '.repeat(Math.ceil(n / 80))}`.slice(0, n);

// ------------------------------------------------------------------ grouping identities
test('grouping: canonical repository identity (main checkout, not basename) and run membership including ended runs', async () => {
  const H = await startHub();
  try {
    const a = makeRepo(path.join(H.tmp, 'one', 'proj'));
    const b = makeRepo(path.join(H.tmp, 'two', 'proj')); // same basename, different repository
    git(a, 'worktree', 'add', '-q', '-b', 'wt', path.join(H.tmp, 'one', 'proj-wt'));
    const wt = path.join(H.tmp, 'one', 'proj-wt');
    await H.hook('claude', 'g1', 'SessionStart', { source: 'startup', cwd: a });
    await H.hook('claude', 'g2', 'SessionStart', { source: 'startup', cwd: b });
    await H.hook('claude', 'g3', 'SessionStart', { source: 'startup', cwd: path.join(wt) });
    const st = await H.until((s) => ['g1', 'g2', 'g3'].every((k) => s.sessions.find((x) => x.id === `claude:${k}`)?.repoKey));
    const by = (k) => st.sessions.find((x) => x.id === `claude:${k}`);
    const real = (p) => fs.realpathSync(p);
    assert.equal(real(by('g1').repoKey), real(a));
    assert.equal(real(by('g2').repoKey), real(b));
    assert.notEqual(by('g1').repoKey, by('g2').repoKey, 'two repos named "proj" stay apart');
    assert.equal(by('g1').project, by('g2').project, 'their basename collides');
    assert.equal(real(by('g3').repoKey), real(a), 'a linked worktree belongs to its main repository');
    assert.equal(by('g3').cwd, wt, 'the folder is the full cwd');

    // A session reused across runs is a member of each, ended runs included (from run_sessions).
    const r1 = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:g1', b: 'claude:g2' }, params: { maxMessages: 10 } })).body;
    await H.api(`/api/runs/${r1.id}/stop`, {});
    const r2 = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:g1', b: 'claude:g3' }, params: { maxMessages: 10 } })).body;
    const s2 = (await H.api('/api/state')).body;
    const runsOf = (k) => s2.sessions.find((x) => x.id === `claude:${k}`).runs;
    assert.deepEqual(runsOf('g1').map((r) => [r.runId, r.role, r.status]), [[r1.id, 'a', 'stopped'], [r2.id, 'a', 'running']]);
    assert.deepEqual(runsOf('g2').map((r) => [r.runId, r.status]), [[r1.id, 'stopped']], 'membership of an ended run is kept');
    assert.ok(runsOf('g2')[0].unboundAt, 'an ended membership has its unbind time');
    assert.deepEqual(runsOf('g3').map((r) => r.runId), [r2.id]);
    // Swapping roles inside one run lists that run once, with both roles.
    await H.api(`/api/runs/${r2.id}/swap`, { a: 'a', b: 'b' });
    const g1 = (await H.api('/api/state')).body.sessions.find((x) => x.id === 'claude:g1').runs;
    assert.equal(g1.filter((r) => r.runId === r2.id).length, 1);
    assert.deepEqual(g1.find((r) => r.runId === r2.id).roles.sort(), ['a', 'b']);
    // A deleted run no longer groups anything.
    await H.api(`/api/runs/${r1.id}/delete`, {});
    assert.deepEqual((await H.api('/api/state')).body.sessions.find((x) => x.id === 'claude:g2').runs, []);
    await H.api(`/api/runs/${r2.id}/stop`, {});
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ topics
test('topics: generated once from the first prompts, stable across turns and restarts, renameable; history is not summarized on load', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-topic-'));
  const llm = fakeLlm(dir);
  let H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  const home = H.tmp;
  try {
    await H.hook('claude', 't1', 'UserPromptSubmit', { prompt: 'Add rate limiting to POST /v2/transfers' });
    await H.hook('claude', 't1', 'Stop', { last_assistant_message: 'done' });
    const st = await H.until((s) => s.sessions.find((x) => x.id === 'claude:t1')?.topic, 12000);
    const t1 = st.sessions.find((x) => x.id === 'claude:t1');
    assert.deepEqual([t1.topic.label, t1.topic.source, t1.topic.model], ['Rate limiter middleware', 'llm', 'test/fake-llm']);
    assert.match(llm.calls(/Name the topic/)[0].prompt, /Add rate limiting to POST \/v2\/transfers/, 'from the first prompt');
    assert.notEqual(t1.model, 'test/fake-llm', 'the hub LLM is never shown as the session model');
    // A second turn changes the rolling summary, never the topic.
    llm.set([{ match: 'Name the topic', reply: '{"topic": "Something else"}' }]);
    await H.hook('claude', 't1', 'UserPromptSubmit', { prompt: 'now fix the flaky test' });
    await H.hook('claude', 't1', 'Stop', { last_assistant_message: 'fixed' });
    await sleep(5000);
    assert.equal(llm.calls(/Name the topic/).length, 1, 'the topic is generated once');
    assert.equal((await H.api('/api/state')).body.sessions.find((x) => x.id === 'claude:t1').topic.label, 'Rate limiter middleware');
    // Manual rename wins and survives a restart; refresh regenerates on request.
    assert.equal((await H.api('/api/sessions/claude:t1/topic', { label: '  Transfers   limits ' })).body.topic.label, 'Transfers limits');
    // A historical session without a topic (only archived prompts).
    await H.hook('codex', 'old1', 'UserPromptSubmit', { prompt: 'Migrate the ledger to SQLite' });
    await H.stop();
    const before = llm.calls().length;
    H = await startHub({ home, env: { AGENTHUB_TEST_LLM: llm.file } });
    await sleep(1500);
    assert.equal(llm.calls().length, before, 'loading the hub does not call the LLM for historical sessions');
    let s = (await H.api('/api/state')).body;
    assert.deepEqual(s.sessions.find((x) => x.id === 'claude:t1').topic, { ...s.sessions.find((x) => x.id === 'claude:t1').topic, label: 'Transfers limits', source: 'user' });
    assert.equal(s.sessions.find((x) => x.id === 'codex:old1').topic ?? null, null, 'uncategorized until asked');
    llm.set([{ match: 'Migrate the ledger', reply: '{"topic": "Ledger storage."}' }]);
    const g = (await H.api('/api/topics/generate', { limit: 10 })).body;
    assert.equal(g.queued, 1, JSON.stringify(g)); // claude:t1 has a topic already
    s = await H.until((x) => x.sessions.find((y) => y.id === 'codex:old1')?.topic);
    assert.equal(s.sessions.find((y) => y.id === 'codex:old1').topic.label, 'Ledger storage', 'trailing punctuation trimmed');
    assert.equal((await H.api('/api/topics/generate', {})).body.queued, 0, 'nothing left: no repeated generation');
    llm.set([{ match: 'Name the topic', reply: '{"topic": "Rate limits v2"}' }]);
    assert.equal((await H.api('/api/sessions/claude:t1/topic', { refresh: true })).body.queued, true);
    s = await H.until((x) => x.sessions.find((y) => y.id === 'claude:t1')?.topic?.source === 'llm');
    assert.equal(s.sessions.find((y) => y.id === 'claude:t1').topic.label, 'Rate limits v2');
    // A failed generation is shown as such and not retried by itself.
    llm.set([{ match: 'Name the topic', error: 'quota' }]);
    await H.hook('claude', 't9', 'UserPromptSubmit', { prompt: 'something new' });
    await H.api('/api/topics/generate', { ids: ['claude:t9'] });
    s = await H.until((x) => x.sessions.find((y) => y.id === 'claude:t9')?.topicState?.status === 'error');
    assert.match(s.sessions.find((y) => y.id === 'claude:t9').topicState.error, /quota/);
    const n = llm.calls(/Name the topic/).length;
    assert.equal((await H.api('/api/topics/generate', { ids: ['claude:t9'] })).body.queued, 0, 'errors wait for an explicit retry');
    assert.equal((await H.api('/api/topics/generate', { ids: ['claude:t9'], retry: true })).body.queued, 1);
    await waitFor(() => llm.calls(/Name the topic/).length === n + 1);
  } finally { await H.stop(); }
});

test('topics without the LLM: honest Uncategorized, nothing invented', async () => {
  const H = await startHub();
  try {
    await H.hook('claude', 'n1', 'UserPromptSubmit', { prompt: 'Add rate limiting' });
    await H.hook('claude', 'n1', 'Stop', { last_assistant_message: 'done' });
    assert.equal((await H.api('/api/topics/generate', {})).status, 409);
    assert.equal((await H.api('/api/sessions/claude:n1/topic', { refresh: true })).status, 409);
    const s = (await H.api('/api/state')).body.sessions.find((x) => x.id === 'claude:n1');
    assert.equal(s.topic ?? null, null);
    assert.equal((await H.api('/api/sessions/claude:n1/topic', { label: 'Mine' })).body.topic.label, 'Mine', 'a manual topic works without the LLM');
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ models
test('models: observed from transcripts (Claude message.model, Codex turn_context, discovered threads), hook model, never the hub LLM', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-test-'));
  const home = path.join(tmp, 'HOME');
  // A Codex thread on disk before the hub starts: discovery reads its model too.
  const d = new Date(); const two = (n) => String(n).padStart(2, '0');
  const day = path.join(home, '.codex', 'sessions', String(d.getFullYear()), two(d.getMonth() + 1), two(d.getDate()));
  fs.mkdirSync(day, { recursive: true });
  const tid = '0199aaaa-bbbb-4ccc-8ddd-eeeeffff0001';
  const ts = d.toISOString();
  fs.writeFileSync(path.join(day, `rollout-2026-10-23T10-00-00-${tid}.jsonl`), [
    { timestamp: ts, type: 'session_meta', payload: { id: tid, cwd: tmp, originator: 'codex_cli_rs', cli_version: '0.1', timestamp: ts } },
    { timestamp: ts, type: 'turn_context', payload: { cwd: tmp, model: 'gpt-old' } },
    { timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: 'hi' } },
    { timestamp: ts, type: 'turn_context', payload: { cwd: tmp, model: 'gpt-disc-model' } },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n');
  const llmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-llm-'));
  const H = await startHub({ home: tmp, env: { AGENTHUB_TEST_LLM: fakeLlm(llmDir).file } });
  try {
    let st = await H.until((s) => s.sessions.find((x) => x.id === `codex:${tid}`)?.model);
    const disc = st.sessions.find((x) => x.id === `codex:${tid}`);
    assert.deepEqual([disc.model, disc.modelSource, disc.requestedModel ?? null], ['gpt-disc-model', 'transcript', null], 'the newest turn_context wins');
    // Claude: the hook's model, then the transcript's (the session switched models).
    const file = path.join(tmp, 'c.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'assistant', timestamp: ts, message: { role: 'assistant', model: 'claude-opus-test', content: [{ type: 'text', text: 'x' }] } })}\n${JSON.stringify({ type: 'assistant', timestamp: ts, message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'y' }] } })}\n`);
    await H.api('/hook/claude', { session_id: 'm1', cwd: tmp, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-sonnet-hook', transcript_path: file });
    st = (await H.api('/api/state')).body;
    assert.deepEqual([st.sessions.find((x) => x.id === 'claude:m1').model, st.sessions.find((x) => x.id === 'claude:m1').modelSource], ['claude-sonnet-hook', 'hook']);
    await H.api('/hook/claude', { session_id: 'm1', cwd: tmp, hook_event_name: 'UserPromptSubmit', prompt: 'p', transcript_path: file });
    await H.api('/hook/claude', { session_id: 'm1', cwd: tmp, hook_event_name: 'Stop', last_assistant_message: longText('reply'), transcript_path: file });
    st = await H.until((s) => s.sessions.find((x) => x.id === 'claude:m1')?.modelSource === 'transcript');
    assert.equal(st.sessions.find((x) => x.id === 'claude:m1').model, 'claude-opus-test', '"<synthetic>" filler is skipped');
    await sleep(5500); // the turn evaluation and rolling summary ran with the hub LLM
    const m1 = (await H.api('/api/sessions/claude:m1')).body;
    assert.equal(m1.summary?.model, 'test/fake-llm', 'the summary records the hub model…');
    assert.equal(m1.model, 'claude-opus-test', '…which never becomes the session model');
  } finally { await H.stop(); }
});

test('launch models: local choices with their sources, requested vs observed model, and the CLI argv', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-test-'));
  const home = path.join(tmp, 'HOME');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "gpt-conf"\nmodel_reasoning_effort = "high"\n[profiles.x]\nmodel = "nope"\n');
  fs.writeFileSync(path.join(home, '.codex', 'models_cache.json'), JSON.stringify({ fetched_at: '2026-10-01T00:00:00Z', client_version: '9.9', models: [{ slug: 'gpt-b', display_name: 'GPT-B', priority: 2, visibility: 'list' }, { slug: 'gpt-a', display_name: 'GPT-A', priority: 1, visibility: 'list', description: 'fast' }, { slug: 'gpt-hidden', priority: 0, visibility: 'hide' }] }));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
  const H = await startHub({ home: tmp, env: PATH_ENV });
  try {
    // A session that reported a model Codex hides (its own reviewer helper), and a helper thread: neither becomes a suggestion.
    await H.api('/hook/codex', { session_id: 'hid1', cwd: tmp, hook_event_name: 'SessionStart', source: 'startup', model: 'gpt-hidden' });
    await H.api('/hook/codex', { session_id: 'help1', cwd: tmp, hook_event_name: 'UserPromptSubmit', prompt: 'This is an app-generated request: suggest a next message', model: 'gpt-helper-only' });
    const cat = (await H.api('/api/launch/models')).body;
    assert.ok(!cat.codex.choices.some((c) => c.id === 'gpt-hidden' || c.id === 'gpt-helper-only'), JSON.stringify(cat.codex.choices));
    assert.deepEqual(cat.codex.choices.map((c) => [c.id, c.source]), [['gpt-a', 'local-cache'], ['gpt-b', 'local-cache'], ['gpt-conf', 'config']], 'hidden entries left out, cache order kept');
    assert.deepEqual(cat.codex.configured, { model: 'gpt-conf', source: '~/.codex/config.toml' });
    assert.match(cat.codex.note, /local model cache \(fetched 2026-10-01, written by Codex 9\.9\)/);
    // The aliases --help quotes, plus the documented family aliases it leaves out; a session's model "test" is no Claude model.
    assert.deepEqual(cat.claude.choices.map((c) => [c.id, c.source]), [['fable', 'alias'], ['opus', 'alias'], ['sonnet', 'alias'], ['haiku', 'alias']]);
    assert.deepEqual(cat.claude.configured, { model: 'opus', source: '~/.claude/settings.json' });
    assert.match(cat.desktop, /in the app/);

    const dir = makeRepo(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-role-'))));
    const run = (await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T', maxRounds: 1 }, launch: { implementer: { provider: 'claude-cli', cwd: dir, model: 'sonnet' }, reviewer: { provider: 'codex-cli', cwd: dir, model: 'gpt-a' } } })).body;
    assert.ok(run.id, JSON.stringify(run));
    const args = (agent) => { try { return JSON.parse(fs.readFileSync(path.join(dir, `fake-${agent}-args.json`), 'utf8')).argv; } catch { return null; } };
    assert.ok(await waitFor(() => args('claude') && args('codex')));
    const ca = args('claude'); const xa = args('codex');
    assert.equal(ca[ca.indexOf('--model') + 1], 'sonnet');
    assert.equal(xa[xa.indexOf('-m') + 1], 'gpt-a');
    const st = await H.until((s) => { const r = s.runs.find((x) => x.id === run.id); return r && Object.values(r.bindings).length === 2 && Object.values(r.bindings).every((sid) => s.sessions.find((x) => x.id === sid)?.modelSource === 'transcript'); }, 20000);
    const R = st.runs.find((x) => x.id === run.id);
    const imp = st.sessions.find((x) => x.id === R.bindings.implementer); const rev = st.sessions.find((x) => x.id === R.bindings.reviewer);
    assert.deepEqual([imp.requestedModel, imp.model], ['sonnet', 'sonnet']);
    assert.deepEqual([rev.requestedModel, rev.model], ['gpt-a', 'gpt-a']);
    await H.api(`/api/runs/${run.id}/stop`, {});
    // Without a model choice nothing is passed: the CLI's own default runs (and is observed).
    const dir2 = makeRepo(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-role-'))));
    const run2 = (await H.api('/api/runs', { flowId: 'review-only', launch: { reviewer: { provider: 'claude-cli', cwd: dir2 } } })).body;
    assert.ok(await waitFor(() => fs.existsSync(path.join(dir2, 'fake-claude-args.json'))));
    assert.ok(!JSON.parse(fs.readFileSync(path.join(dir2, 'fake-claude-args.json'), 'utf8')).argv.includes('--model'));
    const st2 = await H.until((s) => { const r = s.runs.find((x) => x.id === run2.id); const sid = r?.bindings?.reviewer; return sid && s.sessions.find((x) => x.id === sid)?.model; }, 15000);
    const s2 = st2.sessions.find((x) => x.id === st2.runs.find((r) => r.id === run2.id).bindings.reviewer);
    assert.deepEqual([s2.requestedModel ?? null, s2.model], [null, 'fake-claude-default']);
    await H.api(`/api/runs/${run2.id}/stop`, {});
    // Spawn: the chosen model reaches the CLI and comes back as the requested model.
    const sp = (await H.api('/api/spawn', { agent: 'codex', cwd: dir2, prompt: 'hello', model: 'gpt-b' })).body;
    assert.equal(sp.model, 'gpt-b');
    assert.ok(sp.command.includes('-m gpt-b'), sp.command);
    assert.equal((await H.api('/api/spawn', { agent: 'codex', cwd: dir2, prompt: 'x', model: 'bad model;rm' })).status, 400);
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ workspaces
function repoWithAgents(dir, cfg) {
  makeRepo(dir);
  fs.writeFileSync(path.join(dir, 'fake-agent.json'), JSON.stringify(cfg));
  git(dir, 'add', '-A'); git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'agents');
  return fs.realpathSync(dir);
}

test('workspaces: plan preview, shared worktree for every fresh role, per-role worktrees, existing sessions keep their folder', async () => {
  const H = await startHub({ env: PATH_ENV });
  try {
    const repo = repoWithAgents(path.join(H.tmp, 'ws-repo'), { claude: { reply: 'implemented' }, codex: { reply: 'APPROVED' } });
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'uncommitted work in the main checkout');
    const plan = (await H.api('/api/runs/plan-workspace', { flowId: 'implement-review', roles: ['implementer', 'reviewer'], workspace: { mode: 'shared-worktree', root: path.join(repo, 'sub/..'), suffix: 'ab12' } })).body;
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.root, repo); assert.equal(plan.base, 'main'); assert.match(plan.baseCommit, /^[0-9a-f]{40}$/);
    assert.deepEqual(plan.trees.map((t) => [t.roles, t.branch, t.path]), [[['implementer', 'reviewer'], 'codex/implement-review-ab12', path.join(repo, '.worktrees', 'codex-implement-review-ab12')]]);
    const per = (await H.api('/api/runs/plan-workspace', { flowId: 'implement-review', roles: ['implementer', 'reviewer'], workspace: { mode: 'role-worktrees', root: repo, branch: 'codex/feat-x' } })).body;
    assert.deepEqual(per.trees.map((t) => t.branch), ['codex/feat-x-implementer', 'codex/feat-x-reviewer']);
    const bad = (await H.api('/api/runs/plan-workspace', { flowId: 'implement-review', roles: ['implementer'], workspace: { mode: 'shared-worktree', root: repo, base: 'no-such-ref', branch: 'main' } })).body;
    assert.ok(bad.errors.some((e) => /no-such-ref/.test(e)) && bad.errors.some((e) => /branch main already exists/.test(e)), bad.errors.join('; '));

    // Shared: both fresh roles work in the one new tree.
    const run = (await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T', maxRounds: 1 }, workspace: { mode: 'shared-worktree', root: repo, suffix: 'sh1' }, launch: { implementer: { provider: 'claude-cli', cwd: repo }, reviewer: { provider: 'codex-cli', cwd: repo } } })).body;
    assert.ok(run.id, JSON.stringify(run));
    const tree = path.join(repo, '.worktrees', 'codex-implement-review-sh1');
    let R = await waitFor(async () => (await H.api(`/api/runs/${run.id}`)).body.status !== 'starting', 20000) && (await H.api(`/api/runs/${run.id}`)).body;
    assert.notEqual(R.status, 'failed', JSON.stringify(R.history?.slice(-3)));
    assert.equal(R.launch.implementer.cwd, tree); assert.equal(R.launch.reviewer.cwd, tree);
    assert.deepEqual(R.workspace.trees.map((t) => [t.branch, t.state]), [['codex/implement-review-sh1', 'created']]);
    assert.equal(git(tree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'codex/implement-review-sh1');
    assert.ok(!fs.existsSync(path.join(tree, 'dirty.txt')), 'a new tree starts from the committed base, without uncommitted changes');
    const st = (await H.api('/api/state')).body;
    for (const sid of Object.values(R.bindings)) assert.equal(st.sessions.find((x) => x.id === sid).cwd, tree);
    await waitFor(async () => (await H.api(`/api/runs/${run.id}`)).body.status !== 'running', 20000);
    await H.api(`/api/runs/${run.id}/stop`, {});
    assert.ok(fs.existsSync(tree), 'the tree is kept after the run');

    // Per-role trees; an existing session keeps its own folder.
    await H.hook('claude', 'keep', 'SessionStart', { source: 'startup', cwd: H.tmp });
    const run2 = (await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T', maxRounds: 1 }, workspace: { mode: 'role-worktrees', root: repo, branch: 'codex/iso' }, bindings: { reviewer: 'claude:keep' }, launch: { implementer: { provider: 'claude-cli', cwd: repo } } })).body;
    assert.ok(run2.id, JSON.stringify(run2));
    R = (await H.api(`/api/runs/${run2.id}`)).body;
    assert.deepEqual(R.workspace.trees.map((t) => [t.roles, t.branch]), [[['implementer'], 'codex/iso-implementer']], 'no tree for a bound session');
    assert.equal(R.launch.implementer.cwd, path.join(repo, '.worktrees', 'codex-iso-implementer'));
    assert.equal((await H.api('/api/state')).body.sessions.find((x) => x.id === 'claude:keep').cwd, H.tmp);
    await H.api(`/api/runs/${run2.id}/stop`, {});
  } finally { await H.stop(); }
});

test('workspaces: validated before anything starts; a role that fails to start stops only owned processes and keeps the trees', async () => {
  const H = await startHub({ env: PATH_ENV });
  try {
    const repo = repoWithAgents(path.join(H.tmp, 'ws-fail'), { claude: { mode: 'exit' }, codex: { mode: 'silent' } });
    git(repo, 'branch', 'codex/taken-implementer');
    const runsBefore = (await H.api('/api/runs')).body.length;
    const r = await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T' }, workspace: { mode: 'role-worktrees', root: repo, branch: 'codex/taken' }, launch: { implementer: { provider: 'claude-cli', cwd: repo }, reviewer: { provider: 'codex-cli', cwd: repo } } });
    assert.equal(r.status, 400); assert.match(r.body.error, /codex\/taken-implementer already exists/);
    assert.equal((await H.api('/api/runs')).body.length, runsBefore, 'no run was created');
    assert.ok(!fs.existsSync(path.join(repo, '.worktrees')), 'no tree was created');
    assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);

    const run = (await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T' }, workspace: { mode: 'role-worktrees', root: repo, branch: 'codex/pf' }, launch: { implementer: { provider: 'claude-cli', cwd: repo }, reviewer: { provider: 'codex-cli', cwd: repo } } })).body;
    assert.ok(run.id, JSON.stringify(run));
    const R = await waitFor(async () => (await H.api(`/api/runs/${run.id}`)).body.status === 'failed', 20000) && (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R.status, 'failed');
    const note = R.history.find((h) => h.event === 'launch-failed').note;
    assert.match(note, /Worktrees created for this run were kept/);
    for (const t of R.workspace.trees) { assert.equal(t.state, 'created'); assert.ok(fs.existsSync(t.path), `${t.path} kept`); }
    const codexPid = R.launch.reviewer.pid;
    assert.ok(await waitFor(() => !alive(codexPid), 8000), 'the run stopped the codex process it launched');
  } finally { await H.stop(); }
});

test('workspaces: a hub restart while a run is starting reports the kept trees', async () => {
  let H = await startHub({ env: PATH_ENV });
  const home = H.tmp;
  try {
    const repo = repoWithAgents(path.join(H.tmp, 'ws-restart'), { claude: { mode: 'silent' } });
    const run = (await H.api('/api/runs', { flowId: 'review-only', workspace: { mode: 'shared-worktree', root: repo, branch: 'codex/rs' }, launch: { reviewer: { provider: 'claude-cli', cwd: repo } } })).body;
    assert.equal(run.status, 'starting', JSON.stringify(run));
    await waitFor(async () => (await H.api(`/api/runs/${run.id}`)).body.launch?.reviewer?.pid);
    await H.stop();
    H = await startHub({ home, env: PATH_ENV });
    const R = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R.status, 'failed');
    assert.match(R.history.find((h) => h.event === 'launch-failed').note, /restarted[\s\S]*Worktrees created for this run were kept \(nothing is removed automatically\): .*codex-rs \(codex\/rs\)/);
    assert.ok(fs.existsSync(path.join(repo, '.worktrees', 'codex-rs')));
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ hub summaries of run messages
test('summaries: substantive run messages get one hub summary (live, persisted, full text), short ones none; never blocks routing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-sum-'));
  const llm = fakeLlm(dir, [{ match: '^Summarize[\\s\\S]*DELAYME', reply: 'Slow summary.', delayMs: 2500 }]);
  let H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  const home = H.tmp;
  try {
    await H.hook('claude', 'sa', 'SessionStart', { source: 'startup' });
    await H.hook('claude', 'sb', 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:sa', b: 'claude:sb' }, params: { maxMessages: 10 } })).body;
    const sse = await listen(H.base, 'summary');
    const tail = 'THE-VERY-END-OF-THE-MESSAGE';
    const big = `${longText('START DELAYME', 60_000)} ${tail}`;
    const t0 = Date.now();
    await H.hook('claude', 'sa', 'UserPromptSubmit', { prompt: 'go' });
    const stop = await H.hook('claude', 'sa', 'Stop', { last_assistant_message: big });
    assert.equal(stop.status, 200);
    assert.ok(Date.now() - t0 < 2000, `the hook did not wait for the summary (${Date.now() - t0} ms)`);
    await H.hook('claude', 'sb', 'UserPromptSubmit', { prompt: 'x' });
    await H.hook('claude', 'sb', 'Stop', { last_assistant_message: 'READY' });
    const list = async () => (await H.api(`/api/runs/${run.id}/messages`)).body.items;
    let items = await list();
    const bigItem = items.find((m) => m.text === big);
    assert.ok(['pending', 'done'].includes(bigItem.summary?.status), JSON.stringify(bigItem.summary));
    assert.equal(items.find((m) => m.text === 'READY').summary, undefined, 'a short reply gets no summary');
    assert.ok(await waitFor(() => sse.got.some((e) => e.id === bigItem.id && e.summary.status === 'done'), 10000), 'pushed live');
    const ev = sse.got.find((e) => e.id === bigItem.id && e.summary.status === 'done');
    assert.deepEqual([ev.source, ev.runId, ev.sessionId, ev.summary.model], ['message', run.id, 'claude:sa', 'test/fake-llm']);
    for (let i = 0; i < 3; i += 1) items = await list(); // re-listing (reload, reconnect) never asks again
    const calls = llm.calls(/^Summarize/);
    assert.equal(calls.filter((c) => c.prompt.includes('DELAYME')).length, 1, 'one LLM call per message');
    assert.ok(calls[0].prompt.includes(tail), 'the summary reads the full archived text (beyond the clipped window)');
    assert.ok(!calls.some((c) => c.prompt.includes('READY')), 'no call for a short reply');
    const done = items.find((m) => m.id === bigItem.id).summary;
    assert.deepEqual([done.status, done.text], ['done', 'Slow summary.']);
    assert.equal(items.find((m) => m.id === bigItem.id).text, big, 'the original stays whole');
    const since = (await H.api(`/api/runs/${run.id}/summaries?since=0&sinceId=0`)).body;
    assert.deepEqual(since.items.map((x) => x.id), [bigItem.id]);
    assert.equal(since.hasMore, false);
    assert.deepEqual(since.next, { since: done.ts, sinceId: bigItem.id });
    assert.equal((await H.api(`/api/runs/${run.id}/summaries?since=${since.next.since}&sinceId=${since.next.sinceId}`)).body.items.length, 0);
    sse.close();
    await H.stop();
    H = await startHub({ home, env: { AGENTHUB_TEST_LLM: llm.file } });
    assert.equal((await H.api(`/api/messages/${bigItem.id}`)).body.summary.text, 'Slow summary.', 'survives a restart');
    assert.equal((await list()).find((m) => m.id === bigItem.id).summary.text, 'Slow summary.');
    assert.equal(llm.calls(/^Summarize/).length, calls.length, 'and is not regenerated after it');
  } finally { await H.stop(); }
});

test('summaries: older archived messages on demand, unavailable without the LLM, errors retried only when asked', async () => {
  let H = await startHub();
  const home = H.tmp;
  try {
    await H.hook('claude', 'oa', 'SessionStart', { source: 'startup' });
    await H.hook('claude', 'ob', 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:oa', b: 'claude:ob' }, params: { maxMessages: 10 } })).body;
    await H.hook('claude', 'oa', 'UserPromptSubmit', { prompt: longText('OLDPROMPT') });
    let items = (await H.api(`/api/runs/${run.id}/messages`)).body.items;
    const old = items.find((m) => m.text.startsWith('OLDPROMPT'));
    assert.equal(old.summary.status, 'unavailable', 'honest when the hub has no LLM');
    assert.equal((await H.api(`/api/messages/${old.id}/summary`, {})).status, 409);
    await H.api(`/api/runs/${run.id}/stop`, {});
    await H.stop();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-sum2-'));
    const llm = fakeLlm(dir, [{ match: '^Summarize', error: 'rate limited' }]);
    H = await startHub({ home, env: { AGENTHUB_TEST_LLM: llm.file } });
    items = (await H.api(`/api/runs/${run.id}/messages`)).body.items; // listing an ended run's history queues its old messages
    assert.equal(items.find((m) => m.id === old.id).summary.status, 'pending');
    assert.ok(await waitFor(async () => (await H.api(`/api/runs/${run.id}/messages`)).body.items.find((m) => m.id === old.id).summary.status === 'error'));
    const err = (await H.api(`/api/runs/${run.id}/messages`)).body.items.find((m) => m.id === old.id).summary;
    assert.match(err.error, /rate limited/); assert.equal(err.attempts, 1);
    await sleep(500);
    assert.equal(llm.calls(/^Summarize/).length, 1, 'an error is not retried by listing again');
    fs.writeFileSync(llm.file, JSON.stringify({ ...JSON.parse(fs.readFileSync(llm.file, 'utf8')), rules: [{ match: '^Summarize', reply: 'Asked for the limiter.' }] }));
    assert.equal((await H.api(`/api/messages/${old.id}/summary`, {})).body.summary.status, 'pending');
    assert.ok(await waitFor(async () => (await H.api(`/api/messages/${old.id}`)).body.summary?.status === 'done'));
    const ok = (await H.api(`/api/messages/${old.id}`)).body.summary;
    assert.deepEqual([ok.text, ok.attempts], ['Asked for the limiter.', 2]);
    const short = (await H.api(`/api/runs/${run.id}/messages`)).body.items.find((m) => m.text.length < 280);
    if (short) assert.equal((await H.api(`/api/messages/${short.id}/summary`, {})).status, 409, 'short messages have no summary to ask for');
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ review round 1 regressions
test('summary catch-up pages on a (time, id) cursor: more than 500 updates, equal timestamps, nothing skipped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-sumdb-'));
  const db = new Db(path.join(dir, 'state.db'));
  try {
    for (let i = 1; i <= 620; i += 1) db.insertMessage({ id: i, sessionId: 'claude:s', runId: 'r1', ts: 1, kind: 'assistant', text: `m${i}` });
    const realNow = Date.now; Date.now = () => 1_000_000; // every write in "the same millisecond"
    try { for (let i = 1; i <= 600; i += 1) db.setSummary('message', i, { status: 'done', summary: `s${i}` }); } finally { Date.now = realNow; }
    // Rows with exactly the time of the last write (e.g. written by an older hub): the id breaks the tie.
    const lastT = db.summary('message', 600).ts;
    for (let i = 601; i <= 603; i += 1) db.db.prepare("INSERT INTO message_summaries (source, ref_id, status, summary, attempts, created_at, updated_at) VALUES ('message', ?, 'done', 'x', 1, 5, ?)").run(i, lastT);
    const seen = []; let cur = { since: 0, sinceId: 0 }; let pages = 0; let page;
    do { page = db.summariesSince('r1', { ...cur, limit: 500 }); seen.push(...page.items.map((x) => x.id)); cur = page.next; pages += 1; } while (page.hasMore && pages < 10);
    assert.equal(pages, 2);
    assert.equal(seen.length, 603); assert.equal(new Set(seen).size, 603, 'no duplicates, nothing skipped');
    const empty = db.summariesSince('r1', cur);
    assert.deepEqual([empty.items.length, empty.hasMore, empty.next], [0, false, cur], 'an empty page keeps the cursor');
    db.setSummary('message', 604, { status: 'error', error: 'later' });
    assert.deepEqual(db.summariesSince('r1', cur).items.map((x) => x.id), [604], 'a write after the last page arrives next');
  } finally { db.close(); }
});

test('observed model: a long stretch of output after a model switch never brings the older model back; a replaced file is read afresh', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-obs-'));
  const file = path.join(dir, 't.jsonl');
  const asst = (model, text = 'x') => `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', model, content: [{ type: 'text', text }] } })}\n`;
  const filler = () => `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'y'.repeat(300 * 1024) }] } })}\n`;
  fs.writeFileSync(file, asst('model-old') + filler() + asst('model-new'));
  let r = observedModel(file, 'claude', null);
  assert.equal(r.model, 'model-new');
  fs.appendFileSync(file, filler());
  r = observedModel(file, 'claude', r); // the hub persists r with the session: this also covers a restart
  assert.equal(r.model, 'model-new', 'still the newer model after 300 KB more output');
  fs.appendFileSync(file, filler() + filler());
  r = observedModel(file, 'claude', r);
  assert.equal(r.model, 'model-new');
  fs.appendFileSync(file, asst('model-third'));
  assert.equal(observedModel(file, 'claude', r).model, 'model-third');
  fs.writeFileSync(file, asst('model-replaced')); // truncated / replaced
  assert.equal(observedModel(file, 'claude', r).model, 'model-replaced');
});

test('summary requests: a full queue answers deferred (not pending) and nothing is pretended queued', async () => {
  const row = (id) => ({ id, run_id: 'r1', kind: 'assistant', text: 'z'.repeat(400), meta: null, session_id: 'claude:s' });
  const hub = { db: { messageRow: row, summaryRow: () => null, setSummary: () => ({ status: 'done' }), summaryItem: (r) => r }, emit() {}, log() {} };
  const llm = { enabled: true, modelSpec: 'test', ask: () => new Promise(() => {}) }; // never answers: the queue stays full
  const S = new MessageSummaries(hub, llm);
  for (let i = 1; i <= 200; i += 1) assert.equal(S.request(i).summary.status, 'pending');
  const r = S.request(999);
  assert.equal(r.summary.status, 'deferred'); assert.match(r.summary.error, /too many/);
  assert.ok(!S.queued.has(999));
  assert.equal(S.request(5).summary.status, 'pending', 'an id already queued stays pending');
});

test('transcript cache keeps call ids: parallel calls (use A, use B, result A, result B) can be paired exactly', async () => {
  const H = await startHub();
  try {
    const file = path.join(H.tmp, 'par.jsonl');
    await H.hook('claude', 'pa', 'SessionStart', { source: 'startup', transcript_path: file });
    await H.hook('claude', 'pb', 'SessionStart', { source: 'startup' });
    const runId = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:pa', b: 'claude:pb' }, params: { maxMessages: 10 } })).body.id;
    const ts = new Date(Date.now() + 50).toISOString();
    const L = (o) => `${JSON.stringify({ timestamp: ts, ...o })}\n`;
    fs.writeFileSync(file, L({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_A', name: 'Bash', input: { command: 'echo A' } }, { type: 'tool_use', id: 'toolu_B', name: 'Bash', input: { command: 'echo B' } }] } })
      + L({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_A', content: 'out A' }] } })
      + L({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_B', content: 'out B', is_error: true }] } }));
    await sleep(100);
    await H.hook('claude', 'pa', 'Stop', { last_assistant_message: 'done', transcript_path: file });
    let items = [];
    for (let i = 0; i < 40 && items.filter((x) => x.callId).length < 4; i += 1) { items = (await H.api(`/api/runs/${runId}/transcript`)).body.items; await sleep(100); }
    assert.deepEqual(items.filter((x) => x.callId).map((x) => [x.kind, x.callId, x.text]), [['tool_use', 'toolu_A', '{"command":"echo A"}'], ['tool_use', 'toolu_B', '{"command":"echo B"}'], ['tool_result', 'toolu_A', 'out A'], ['tool_result', 'toolu_B', 'out B']]);
    assert.equal(items.find((x) => x.callId === 'toolu_B' && x.kind === 'tool_result').isError, true);
    await H.api(`/api/runs/${runId}/stop`, {});
  } finally { await H.stop(); }
});

test('topics: a fresh flow role (driven by hub instructions, not typed prompts) gets a topic from what it was told to do', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-ftopic-'));
  const llm = fakeLlm(dir);
  const H = await startHub({ env: { ...PATH_ENV, AGENTHUB_TEST_LLM: llm.file } });
  try {
    const work = makeRepo(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-role-'))));
    fs.writeFileSync(path.join(work, 'fake-agent.json'), JSON.stringify({ claude: { reply: 'implemented the limiter' } }));
    const run = (await H.api('/api/runs', { flowId: 'review-only', launch: { reviewer: { provider: 'claude-cli', cwd: work } } })).body;
    assert.ok(run.id, JSON.stringify(run));
    const st = await H.until((s) => { const sid = s.runs.find((r) => r.id === run.id)?.bindings?.reviewer; return sid && s.sessions.find((x) => x.id === sid)?.topic; }, 25000);
    const sid = st.runs.find((r) => r.id === run.id).bindings.reviewer;
    assert.equal(st.sessions.find((x) => x.id === sid).topic.label, 'Rate limiter middleware');
    const prompt = llm.calls(/Name the topic/).at(-1).prompt;
    assert.match(prompt, /Review the existing Git branch/, 'the step instruction the hub delivered'); assert.doesNotMatch(prompt, /reply with the single word READY/);
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); }
});

function hookedRepo(dir, script) {
  const repo = repoWithAgents(dir, { claude: { mode: 'silent' }, codex: { mode: 'silent' } });
  const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
  fs.writeFileSync(hook, `#!/bin/sh\n${script}\n`); fs.chmodSync(hook, 0o755);
  return repo;
}

test('workspaces: a creation that fails half-way reports what git and the disk still hold; untried trees are not-created', async () => {
  const H = await startHub({ env: PATH_ENV });
  try {
    const repo = hookedRepo(path.join(H.tmp, 'ws-hook'), 'exit 1'); // git leaves the new tree and branch registered
    const run = (await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T' }, workspace: { mode: 'role-worktrees', root: repo, branch: 'codex/hk' }, launch: { implementer: { provider: 'claude-cli', cwd: repo }, reviewer: { provider: 'codex-cli', cwd: repo } } })).body;
    assert.equal(run.status, 'failed', JSON.stringify(run.history?.slice(-2)));
    const [t1, t2] = run.workspace.trees;
    assert.equal(t1.state, 'failed'); assert.deepEqual(t1.residue, { branch: true, path: true, registered: true });
    assert.equal(t2.state, 'not-created'); assert.ok(!fs.existsSync(t2.path));
    assert.match(run.history.find((h) => h.event === 'launch-failed').note, /kept[\s\S]*codex-hk-implementer: registered worktree and branch codex\/hk-implementer left by the failed creation/);
    assert.ok(Object.values(run.launch).every((L) => !L.pid), 'nothing was launched');
  } finally { await H.stop(); }
});

test('workspaces: stopping the run while its first tree is created stops before the next one', async () => {
  const H = await startHub({ env: PATH_ENV });
  try {
    const repo = hookedRepo(path.join(H.tmp, 'ws-slow'), 'sleep 1.5');
    const started = H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T' }, workspace: { mode: 'role-worktrees', root: repo, branch: 'codex/sl' }, launch: { implementer: { provider: 'claude-cli', cwd: repo }, reviewer: { provider: 'codex-cli', cwd: repo } } });
    let id = null;
    for (let i = 0; i < 50 && !id; i += 1) { id = (await H.api('/api/runs')).body.find((r) => r.workspace?.branch === 'codex/sl')?.id; if (!id) await sleep(50); }
    assert.ok(id, 'the run exists while its trees are created');
    await H.api(`/api/runs/${id}/stop`, {});
    const run = (await started).body;
    assert.equal(run.status, 'stopped');
    assert.deepEqual(run.workspace.trees.map((t) => t.state), ['created', 'not-created']);
    assert.ok(!fs.existsSync(run.workspace.trees[1].path), 'the second tree was never created');
    assert.ok(Object.values(run.launch).every((L) => !L.pid), 'no process was launched');
    assert.ok(run.history.some((h) => h.event === 'worktrees-stopped'));
  } finally { await H.stop(); }
});

test('workspaces: runs that rely on the default names never collide', async () => {
  const H = await startHub({ env: PATH_ENV });
  try {
    const repo = repoWithAgents(path.join(H.tmp, 'ws-def'), { claude: { mode: 'exit' } });
    const p1 = (await H.api('/api/runs/plan-workspace', { flowId: 'review-only', roles: ['reviewer'], workspace: { mode: 'shared-worktree', root: repo } })).body;
    assert.match(p1.suffix, /^[0-9a-f]{6}$/); assert.equal(p1.trees[0].branch, `codex/review-only-${p1.suffix}`);
    const again = (await H.api('/api/runs/plan-workspace', { flowId: 'review-only', roles: ['reviewer'], workspace: { mode: 'shared-worktree', root: repo, suffix: p1.suffix } })).body;
    assert.equal(again.trees[0].branch, p1.trees[0].branch, 'passing the suffix back repeats the preview');
    const a = (await H.api('/api/runs', { flowId: 'review-only', workspace: { mode: 'shared-worktree', root: repo }, launch: { reviewer: { provider: 'claude-cli', cwd: repo } } })).body;
    const b = (await H.api('/api/runs', { flowId: 'review-only', workspace: { mode: 'shared-worktree', root: repo }, launch: { reviewer: { provider: 'claude-cli', cwd: repo } } })).body;
    assert.ok(a.workspace && b.workspace, JSON.stringify([a.error, b.error]));
    assert.notEqual(a.workspace.trees[0].branch, b.workspace.trees[0].branch);
    for (const r of [a, b]) assert.equal(r.workspace.trees[0].state, 'created');
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ review round 2 regressions
test('observed model: a switch followed by large output between two reads is seen, also beyond one read budget, in one long line, and once an unfinished line completes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-obs2-'));
  const file = path.join(dir, 't.jsonl');
  const asst = (model, text = 'x') => `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', model, content: [{ type: 'text', text }] } })}\n`;
  const out = (kb) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'o'.repeat(kb * 1024) }] } })}\n`;
  fs.writeFileSync(file, asst('model-old'));
  let r = observedModel(file, 'claude', null);
  assert.equal(r.model, 'model-old');
  // The switch and 600 KB of tool output arrive before the next read.
  fs.appendFileSync(file, asst('model-new') + out(300) + out(300));
  r = observedModel(file, 'claude', r);
  assert.equal(r.model, 'model-new', 'the switch is not lost behind the output');
  r = observedModel(file, 'claude', r);
  assert.equal(r.model, 'model-new', 'and later reads keep it');
  // More than one read budget before the switch: the first read stops at the budget, the next one continues.
  fs.appendFileSync(file, Array.from({ length: 10 }, () => out(1000)).join('') + asst('model-third') + out(600));
  r = observedModel(file, 'claude', r);
  assert.equal(r.more, true); assert.equal(r.model, 'model-new', 'not reached yet');
  for (let i = 0; i < 5 && r.more; i += 1) r = observedModel(file, 'claude', r);
  assert.equal(r.more, false); assert.equal(r.model, 'model-third');
  assert.equal(r.size, fs.statSync(file).size);
  // One line longer than a read chunk that names the model.
  fs.appendFileSync(file, asst('model-long-line', 'L'.repeat(3 * 1024 * 1024)));
  r = observedModel(file, 'claude', r);
  assert.equal(r.model, 'model-long-line');
  // An unfinished last line is not consumed: once the writer finishes it, it counts.
  const line = asst('model-late');
  fs.appendFileSync(file, line.slice(0, 40));
  r = observedModel(file, 'claude', r);
  assert.equal(r.model, 'model-long-line');
  fs.appendFileSync(file, line.slice(40));
  r = observedModel(file, 'claude', r);
  assert.equal(r.model, 'model-late');
  // Codex: turn_context switch, then output, between reads.
  const cfile = path.join(dir, 'c.jsonl');
  const tc = (model) => `${JSON.stringify({ type: 'turn_context', payload: { model } })}\n`;
  const msg = (kb) => `${JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'm'.repeat(kb * 1024) } })}\n`;
  fs.writeFileSync(cfile, tc('gpt-old'));
  let c = observedModel(cfile, 'codex', null);
  fs.appendFileSync(cfile, tc('gpt-new') + msg(600));
  c = observedModel(cfile, 'codex', c);
  assert.equal(c.model, 'gpt-new');
});

test('workspaces: residue and restart recovery through a symlinked repository path (git lists the real path)', async () => {
  let H = await startHub({ env: PATH_ENV });
  const home = H.tmp;
  try {
    const real = hookedRepo(path.join(H.tmp, 'ws-real'), 'exit 1');
    const link = path.join(H.tmp, 'ws-link');
    fs.symlinkSync(real, link);
    const run = (await H.api('/api/runs', { flowId: 'review-only', workspace: { mode: 'shared-worktree', root: link, branch: 'codex/ln' }, launch: { reviewer: { provider: 'claude-cli', cwd: link } } })).body;
    assert.equal(run.status, 'failed');
    assert.deepEqual(run.workspace.trees[0].residue, { branch: true, path: true, registered: true }, 'registered, though git reports the real path');
    assert.equal(run.workspace.root, real, 'the plan holds the canonical repository path');
    // Restart while starting: a tree created through the symlinked path is recognised as created.
    fs.rmSync(path.join(real, '.git', 'hooks', 'post-checkout'));
    const r2 = (await H.api('/api/runs', { flowId: 'review-only', workspace: { mode: 'shared-worktree', root: link, branch: 'codex/ln2' }, launch: { reviewer: { provider: 'claude-cli', cwd: link } } })).body;
    assert.equal(r2.status, 'starting', JSON.stringify(r2.history?.slice(-2)));
    await H.stop();
    // Simulate an older record holding the symlinked path (the hub was stopped mid-creation).
    const db = new (await import('node:sqlite')).DatabaseSync(path.join(home, 'hub', 'state.db'));
    const row = db.prepare('SELECT data FROM runs WHERE id = ?').get(r2.id);
    const data = JSON.parse(row.data);
    data.workspace.trees[0].path = path.join(link, '.worktrees', 'codex-ln2'); data.workspace.trees[0].state = 'planned'; data.workspace.root = link;
    db.prepare('UPDATE runs SET data = ? WHERE id = ?').run(JSON.stringify(data), r2.id); db.close();
    H = await startHub({ home, env: PATH_ENV });
    const R = (await H.api(`/api/runs/${r2.id}`)).body;
    assert.equal(R.status, 'failed');
    assert.equal(R.workspace.trees[0].state, 'created');
    assert.match(R.history.find((h) => h.event === 'launch-failed').note, /were kept[\s\S]*codex-ln2 \(codex\/ln2\)/);
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ review round 3 regressions
test('topics: a hand-set topic wins over a generation that was already running (success and failure)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-trev-'));
  const llm = fakeLlm(dir);
  const H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  try {
    await H.hook('claude', 'tr1', 'UserPromptSubmit', { prompt: 'Add rate limiting' });
    await H.hook('claude', 'tr2', 'UserPromptSubmit', { prompt: 'Fix the flaky test' });
    // Deferred success: the model answers after the user named the topic.
    llm.set([{ match: 'Name the topic[\\s\\S]*rate limiting', reply: '{"topic": "Generated late"}', delayMs: 1200 }]);
    assert.equal((await H.api('/api/sessions/claude:tr1/topic', { refresh: true })).body.queued, true);
    await sleep(200);
    await H.api('/api/sessions/claude:tr1/topic', { label: 'My manual topic' });
    // Deferred failure: the model fails after the user named the topic.
    llm.set([{ match: 'Name the topic[\\s\\S]*flaky', error: 'late failure', delayMs: 1200 }]);
    await sleep(1300); // tr1's job finishes first (one at a time)
    assert.equal((await H.api('/api/sessions/claude:tr2/topic', { refresh: true })).body.queued, true);
    await sleep(200);
    await H.api('/api/sessions/claude:tr2/topic', { label: 'Flaky test' });
    await sleep(1500);
    const s = (await H.api('/api/state')).body.sessions;
    const t1 = s.find((x) => x.id === 'claude:tr1'); const t2 = s.find((x) => x.id === 'claude:tr2');
    assert.deepEqual([t1.topic.label, t1.topic.source, t1.topicState ?? null], ['My manual topic', 'user', null]);
    assert.deepEqual([t2.topic.label, t2.topic.source, t2.topicState ?? null], ['Flaky test', 'user', null], 'the late failure is not reported over the edit');
    assert.equal(llm.calls(/Name the topic/).length, 2, 'both generations did run');
  } finally { await H.stop(); }
});

test('models: sessions known before a start get their model without a new turn (startup and periodic check)', async () => {
  let H = await startHub();
  const home = H.tmp;
  const file = path.join(H.tmp, 'known.jsonl');
  const asst = (model) => `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', model, content: [{ type: 'text', text: 'x' }] } })}\n`;
  try {
    await H.hook('claude', 'kn', 'SessionStart', { source: 'startup', transcript_path: file, model: '' }); // no model, no turn
    fs.writeFileSync(file, asst('claude-known-1'));
    let st = await H.until((s) => s.sessions.find((x) => x.id === 'claude:kn')?.model, 8000);
    assert.equal(st.sessions.find((x) => x.id === 'claude:kn').model, 'claude-known-1', 'the periodic check found it');
    await H.stop();
    fs.appendFileSync(file, asst('claude-known-2')); // worked while the hub was down
    H = await startHub({ home });
    st = (await H.api('/api/state')).body;
    assert.equal(st.sessions.find((x) => x.id === 'claude:kn').model, 'claude-known-2', 'the startup pass caught up');
  } finally { await H.stop(); }
});

test('workspaces: the trees start at the previewed commit; a base that moved after the preview is refused before anything is created', async () => {
  const H = await startHub({ env: PATH_ENV });
  try {
    const repo = repoWithAgents(path.join(H.tmp, 'ws-pin'), { claude: { mode: 'silent' } });
    const ws = { mode: 'shared-worktree', root: repo, branch: 'codex/pin' };
    const plan = (await H.api('/api/runs/plan-workspace', { flowId: 'review-only', roles: ['reviewer'], workspace: ws })).body;
    fs.writeFileSync(path.join(repo, 'later.txt'), 'x'); git(repo, 'add', '-A'); git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'later');
    const moved = await H.api('/api/runs', { flowId: 'review-only', workspace: { ...ws, baseCommit: plan.baseCommit }, launch: { reviewer: { provider: 'claude-cli', cwd: repo } } });
    assert.equal(moved.status, 400); assert.match(moved.body.error, /moved since the preview/);
    assert.ok(!fs.existsSync(path.join(repo, '.worktrees', 'codex-pin')), 'nothing created');
    const plan2 = (await H.api('/api/runs/plan-workspace', { flowId: 'review-only', roles: ['reviewer'], workspace: ws })).body;
    const run = (await H.api('/api/runs', { flowId: 'review-only', workspace: { ...ws, baseCommit: plan2.baseCommit }, launch: { reviewer: { provider: 'claude-cli', cwd: repo } } })).body;
    assert.equal(run.workspace.baseCommit, plan2.baseCommit);
    assert.equal(git(path.join(repo, '.worktrees', 'codex-pin'), 'rev-parse', 'HEAD'), plan2.baseCommit, 'HEAD is the previewed commit');
    assert.equal((await H.api('/api/runs/plan-workspace', { flowId: 'review-only', roles: ['reviewer'], workspace: { ...ws, branch: 'codex/pin3', baseCommit: 'nothex' } })).body.errors[0], 'baseCommit must be a commit id (7–40 hex digits)');
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); }
});
