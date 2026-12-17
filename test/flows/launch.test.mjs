import { startCodeHub as startHub } from '../code-fixture.mjs';
// Fresh sessions per role: the hub launches `claude -p` / `codex exec` (here: test/fake-agent.mjs
// behind wrapper scripts on PATH), binds them from their first hook, never routes their READY turn,
// holds their Stop hooks between steps, and cleans up after startup failures and timeouts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { sleep, makeRepo } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-fakebin-'));
for (const agent of ['claude', 'codex']) {
  const f = path.join(BIN, agent);
  fs.writeFileSync(f, `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, 'test', 'fake-agent.mjs')}" ${agent} "$@"\n`);
  fs.chmodSync(f, 0o755);
}
// The fake agents write their argv and transcript into their disposable checkout.
const ENV = { PATH: `${BIN}:/usr/bin:/bin`, AGENTHUB_HOLD_SECONDS: '30' };

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const waitFor = async (pred, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await pred()) return true; await sleep(100); } return !!(await pred()); };
const workdir = (cfg) => { const d = makeRepo(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-role-')))); fs.writeFileSync(path.join(d, 'fake-agent.json'), JSON.stringify(cfg)); return d; };
const argsOf = (dir, agent) => { try { return JSON.parse(fs.readFileSync(path.join(dir, `fake-${agent}-args.json`), 'utf8')); } catch { return null; } };

let H;
const QUEUE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-fakequeue-'));
before(async () => { H = await startHub({ env: { ...ENV, AGENTHUB_LAUNCH_TIMEOUT_SECONDS: '30', FAKE_QUEUE_DIR: QUEUE_DIR } }); });
after(async () => { await H.stop(); });

test('providers: the CLIs are automatic, the desktop apps are assisted deep links', async () => {
  const list = (await H.api('/api/launch/providers')).body;
  assert.deepEqual(list.map((p) => p.id), ['claude-cli', 'codex-cli', 'codex-app', 'claude-desktop']);
  assert.ok(list.find((p) => p.id === 'claude-cli').available && list.find((p) => p.id === 'codex-cli').available, 'found on PATH');
  assert.equal(list.find((p) => p.id === 'codex-cli').defaultSandbox, 'workspace-write', 'no sandbox in ~/.codex/config.toml → workspace-write');
  assert.match(list.find((p) => p.id === 'codex-app').detail, /You press Send/);
  assert.match(list.find((p) => p.id === 'claude-desktop').detail, /confirm the folder and press Send/);
  assert.equal(list.find((p) => p.id === 'claude-cli').defaultPermissionMode, 'auto');
  assert.deepEqual(list.find((p) => p.id === 'claude-cli').effortLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(list.find((p) => p.id === 'codex-cli').effortLevels, ['low', 'medium', 'high', 'xhigh']);
  for (const p of list.filter(p => p.assisted)) assert.equal(p.effortLevels, undefined);
  for (const id of ['codex-app', 'claude-desktop']) { const p = list.find((x) => x.id === id); assert.equal(p.assisted, true); assert.equal(p.kind, 'desktop'); }
});

test('assisted desktop role: deep link with a startup token; registers from the prompt it carries; READY not routed', async () => {
  const dir = workdir({ claude: { reply: 'implemented via cli' } });
  const res = await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T', maxRounds: 2 }, launch: { implementer: { provider: 'claude-cli', cwd: dir }, reviewer: { provider: 'codex-app', cwd: dir } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const L = res.body.launch.reviewer;
  assert.equal(L.state, 'awaiting-user'); assert.equal(L.hold, false, 'the app keeps its own thread open; no held hook');
  assert.ok(L.url.startsWith(`codex://threads/new?path=${encodeURIComponent(dir)}&prompt=`), L.url);
  const prompt = decodeURIComponent(L.url.split('&prompt=')[1]);
  assert.ok(prompt.includes(`Set working folder to ${JSON.stringify(dir)}`));
  assert.ok(prompt.includes(L.token) && /^agenthub-launch:[0-9a-f]+$/.test(L.token), 'the prefilled prompt carries the startup token');
  assert.ok((await H.api('/api/state')).body.alerts.some((a) => a.runId === res.body.id && /press Send/.test(a.title)), 'the user is told to act');
  // a desktop prompt without the token does not register; the one with it does
  await H.hook('codex', 'desk-other', 'UserPromptSubmit', { prompt: 'unrelated', cwd: dir });
  assert.equal((await H.api(`/api/runs/${res.body.id}`)).body.launch.reviewer.state, 'awaiting-user');
  await H.hook('codex', 'desk-rev', 'SessionStart', { source: 'startup', cwd: dir });
  await H.hook('codex', 'desk-rev', 'UserPromptSubmit', { prompt, cwd: dir });
  let R = await H.until((s) => s.runs.find((r) => r.id === res.body.id)?.status === 'running', 8000);
  R = (await H.api(`/api/runs/${res.body.id}`)).body;
  assert.equal(R.status, 'running'); assert.equal(R.bindings.reviewer, 'codex:desk-rev'); assert.equal(R.launch.reviewer.state, 'registered');
  const ready = (await H.hook('codex', 'desk-rev', 'Stop', { last_assistant_message: 'READY', cwd: dir })).body;
  // READY is never routed; if the CLI implementer already finished, the review prompt rides on this Stop.
  assert.ok(!ready.decision || /REVIEWER/.test(ready.reason), JSON.stringify(ready));
  // the CLI implementer works, then the review goes to the desktop thread
  await H.until((s) => s.runs.find((r) => r.id === res.body.id)?.step === 'review', 15000);
  R = (await H.api(`/api/runs/${res.body.id}`)).body;
  assert.equal(R.step, 'review');
  assert.ok(!R.history.some((h) => h.event === 'message' && h.message === 'READY'));
  // The review prompt went to the idle thread's Codex queue: submitted, not delivered. A turn with other text answers nothing.
  const queuedFile = path.join(QUEUE_DIR, 'queued-desk-rev');
  if (!ready.decision) {
    assert.ok(await waitFor(() => fs.existsSync(queuedFile), 8000), 'the review prompt was submitted to the Codex queue');
    await H.hook('codex', 'desk-rev', 'UserPromptSubmit', { prompt: 'something else', cwd: dir });
    await H.hook('codex', 'desk-rev', 'Stop', { last_assistant_message: 'APPROVED unrelated', cwd: dir });
    assert.equal((await H.api(`/api/runs/${res.body.id}`)).body.step, 'review', 'an unrelated turn does not answer the queued step');
    await H.hook('codex', 'desk-rev', 'UserPromptSubmit', { prompt: fs.readFileSync(queuedFile, 'utf8'), cwd: dir });
  } else await H.hook('codex', 'desk-rev', 'UserPromptSubmit', { prompt: 'review it', cwd: dir });
  await H.hook('codex', 'desk-rev', 'Stop', { last_assistant_message: 'APPROVED fine', cwd: dir });
  R = (await H.until((s) => s.runs.find((r) => r.id === res.body.id)?.status === 'done', 8000)).runs.find((r) => r.id === res.body.id);
  assert.equal(R.status, 'done');
  await H.hook('codex', 'desk-rev', 'SessionEnd', { reason: 'other' });
  await H.hook('codex', 'desk-other', 'SessionEnd', { reason: 'other' });
  // Claude desktop gets its documented link too
  const c = (await H.api('/api/runs', { flowId: 'review-only', launch: { reviewer: { provider: 'claude-desktop', cwd: dir } } })).body;
  assert.ok(c.launch.reviewer.url.startsWith(`claude://code/new?folder=${encodeURIComponent(dir)}&q=`));
  assert.ok(new URL(c.launch.reviewer.url).searchParams.get('q').includes(`Set working folder to ${JSON.stringify(dir)}`));
  await H.api(`/api/runs/${c.id}/stop`, {});
});

test('a hold run keeps a bound role that is not expected held (it is not dropped after an unrelated turn)', async () => {
  await H.hook('claude', 'hr-a', 'SessionStart', { source: 'startup' }); await H.hook('codex', 'hr-b', 'SessionStart', { source: 'startup' });
  const run = (await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:hr-a', b: 'codex:hr-b' }, params: { task: 'T' }, hold: true })).body;
  await H.hook('claude', 'hr-a', 'UserPromptSubmit', { prompt: 'go' });
  let answered = false;
  const bStop = H.hook('codex', 'hr-b', 'Stop', { last_assistant_message: 'ready, waiting' }).then((r) => { answered = true; return r; });
  await sleep(800);
  assert.equal(answered, false, 'b (not expected) waits in its Stop hook instead of being released');
  H.hook('claude', 'hr-a', 'Stop', { last_assistant_message: 'first ping' }).catch(() => null); // a is held in turn; released when the run stops
  const got = await Promise.race([bStop, sleep(8000).then(() => null)]);
  assert.equal(got?.body?.decision, 'block', 'the first assignment reached b through the held hook');
  assert.match(got.body.reason, /first ping/);
  await H.api(`/api/runs/${run.id}/stop`, {});
  for (const [ag, id] of [['claude', 'hr-a'], ['codex', 'hr-b']]) await H.hook(ag, id, 'SessionEnd', { reason: 'other' });
});

test('specialist review restricts fresh CLI reviewers even when the API requests write access', async () => {
  const dir = workdir({ claude: { mode: 'silent' }, codex: { mode: 'silent' } });
  await H.hook('claude', 'specialist-author', 'SessionStart', { cwd: dir });
  const result = await H.api('/api/runs', {
    flowId: 'specialist-review', bindings: { implementer: 'claude:specialist-author' },
    launch: { correctness: { provider: 'claude-cli', cwd: dir, permissionMode: 'acceptEdits' }, tests: { provider: 'codex-cli', cwd: dir, sandbox: 'workspace-write' } },
    params: { task: 'Review the commit' },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  try {
    assert.ok(await waitFor(() => argsOf(dir, 'claude') && argsOf(dir, 'codex')));
    const cl = argsOf(dir, 'claude').argv, cx = argsOf(dir, 'codex').argv;
    assert.equal(cl[cl.indexOf('--permission-mode') + 1], 'plan');
    assert.equal(cx[cx.indexOf('--sandbox') + 1], 'read-only');
  } finally { await H.api(`/api/runs/${result.body.id}/stop`, {}); }
});

test('launch validation: sandbox and permission bypasses, both-bound-and-launched, bad cwd', async () => {
  const dir = workdir({});
  await H.hook('claude', 'lv-1', 'SessionStart', { source: 'startup' });
  const start = (launch, bindings = {}) => H.api('/api/runs', { flowId: 'implement-review', bindings, launch, params: { task: 'T' } });
  let r = await start({ implementer: { provider: 'claude-cli', cwd: dir, permissionMode: 'bypassPermissions' }, reviewer: { provider: 'codex-cli', cwd: dir } });
  assert.equal(r.status, 400); assert.match(r.body.error, /bypassPermissions is not allowed/);
  r = await start({ implementer: { provider: 'claude-cli', cwd: dir }, reviewer: { provider: 'codex-cli', cwd: dir, sandbox: 'danger-full-access' } });
  assert.equal(r.status, 400); assert.match(r.body.error, /danger-full-access is not allowed/);
  r = await start({ implementer: { provider: 'claude-cli', cwd: dir } }, { implementer: 'claude:lv-1', reviewer: 'claude:lv-1' });
  assert.equal(r.status, 400); assert.match(r.body.error, /both bound to a session and launched/);
  r = await start({ implementer: { provider: 'claude-cli', cwd: '/nonexistent/x' }, reviewer: { provider: 'codex-cli', cwd: dir } });
  assert.equal(r.status, 400); assert.match(r.body.error, /not a directory/);
  r = await start({ implementer: { provider: 'claude-cli', cwd: H.fakeHome }, reviewer: { provider: 'codex-cli', cwd: dir } });
  assert.equal(r.status, 400, 'the home directory is refused');
  for (const effort of ['bogus', 'max', 4]) {
    r = await start({ implementer: { provider: 'claude-cli', cwd: dir }, reviewer: { provider: 'codex-cli', cwd: dir, effort } });
    assert.equal(r.status, 400); assert.match(r.body.error, /effort must/);
  }
  assert.equal(argsOf(dir, 'claude'), null, 'nothing was started');
  await H.hook('claude', 'lv-1', 'SessionEnd', { reason: 'other' });
});

test('fresh Claude + Codex roles: registered from their first hook, READY not routed, held between steps, run completes, processes exit', async () => {
  const dir = workdir({ claude: { reply: 'implemented the change' }, codex: { reply: 'APPROVED looks fine', flushLate: true } });
  const res = await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'Add a feature', maxRounds: 3 }, launch: { implementer: { provider: 'claude-cli', cwd: dir, model: 'opus', effort: 'max' }, reviewer: { provider: 'codex-cli', cwd: dir, model: 'test-codex', effort: 'xhigh' } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const run = res.body;
  assert.equal(run.status, 'starting', 'the run waits for the launched sessions');
  assert.ok(run.launch.implementer.pid && run.launch.reviewer.pid, 'both processes started');
  const st = await H.until((s) => s.runs.find((r) => r.id === run.id)?.status === 'done', 20000);
  const R = (await H.api(`/api/runs/${run.id}`)).body;
  assert.equal(R.status, 'done', `run finished (${st.runs.find((r) => r.id === run.id)?.status}): ${JSON.stringify(R.history.map((h) => h.event))}`);
  assert.equal(R.outcome, 'approved');
  assert.equal(R.history.filter((h) => h.event === 'registered').length, 2);
  assert.ok(R.history.findIndex((h) => h.event === 'started') > R.history.findLastIndex((h) => h.event === 'registered'), 'the first step started only after both registered');
  assert.ok(!R.history.some((h) => h.event === 'message' && /^READY/.test(h.message)), 'no READY turn was routed');
  assert.match(R.history.find((h) => h.event === 'message' && h.role === 'implementer').message, /implemented the change/);
  assert.ok(R.history.some((h) => h.event === 'delivered' && h.transport === 'stop-hook'), 'steps reached the held sessions through their Stop hooks');
  assert.equal(R.launch.implementer.state, 'registered'); assert.equal(R.launch.implementer.sessionId, R.bindings.implementer);
  assert.match(R.bindings.implementer, /^claude:/); assert.match(R.bindings.reviewer, /^codex:/);
  // command lines: explicit, policy-respecting flags
  const cl = argsOf(dir, 'claude'); const cx = argsOf(dir, 'codex');
  assert.equal(R.launch.implementer.effort, 'max'); assert.equal(R.launch.reviewer.effort, 'xhigh');
  assert.equal(cl.argv[cl.argv.indexOf('--effort') + 1], 'max');
  assert.equal(cl.argv[cl.argv.indexOf('--model') + 1], 'opus');
  assert.ok(cx.argv.includes('model_reasoning_effort="xhigh"'));
  assert.equal(cx.argv[cx.argv.indexOf('-m') + 1], 'test-codex');
  for (const args of [cl, cx]) assert.ok(args.argv.at(-1).includes(`Set working folder to ${JSON.stringify(dir)}`));
  assert.equal(`claude:${cl.sessionId}`, R.bindings.implementer, 'Claude got the hub-chosen session id');
  assert.ok(cl.argv.includes('-p') && cl.argv.join(' ').includes('--permission-mode auto'), 'Claude defaults to auto (classifier-reviewed), not acceptEdits');
  assert.ok(cx.argv.join(' ').includes('--sandbox workspace-write'), 'codex exec gets workspace-write when the config sets no sandbox');
  for (const a of [...cl.argv, ...cx.argv]) assert.doesNotMatch(a, /dangerously-skip-permissions|bypassPermissions|dangerously-bypass-approvals|danger-full-access/);
  assert.equal(cx.launchId, R.launch.reviewer.launchId, 'the launch id reached the codex process environment');
  // both processes exit once the run is over (their holds are released)
  assert.ok(await waitFor(async () => { const x = (await H.api(`/api/runs/${run.id}`)).body; return x.launch.implementer.exit && x.launch.reviewer.exit; }), 'both launched processes exited');
  assert.ok(!alive(cl.pid) && !alive(cx.pid));
  // archive: both sessions' messages (READY included, flagged), and the cached transcripts
  const msgs = (await H.api(`/api/runs/${run.id}/messages?limit=500`)).body;
  for (const role of ['implementer', 'reviewer']) {
    const startup = msgs.items.find((m) => m.sessionId === R.bindings[role] && m.kind === 'user');
    assert.deepEqual(startup.meta, { launchPrompt: true, runId: run.id, role }, 'launcher prompt has explicit provenance, for both agents');
    assert.ok(msgs.items.some((m) => m.sessionId === R.bindings[role] && m.kind === 'user' && !m.meta?.launchPrompt), 'later prompts are not labelled as launcher instructions');
  }
  assert.ok(msgs.items.some((m) => m.sessionId === R.bindings.implementer && m.meta?.launchReady && m.text === 'READY'), 'READY turn archived and flagged');
  assert.ok(msgs.items.some((m) => m.sessionId === R.bindings.reviewer && /^APPROVED/.test(m.text)));
  const tr = (await H.api(`/api/runs/${run.id}/transcript?limit=500`)).body;
  assert.ok(await waitFor(async () => (await H.api(`/api/runs/${run.id}/transcript?limit=500`)).body.items.some((e) => e.sessionId === R.bindings.reviewer && e.source === 'transcript' && /^APPROVED/.test(e.text)), 12000), 'the late-flushed codex reply reached the cache');
  assert.ok(tr.items.some((e) => e.sessionId === R.bindings.implementer && e.source === 'transcript' && /implemented the change/.test(e.text)), 'claude transcript cached');
  assert.equal(st.sessions.filter((s) => s.run?.id === run.id).length, 0, 'nothing is left bound');
});

test('a launch that exits before registering fails the run, with its output, and the other launched process is stopped', async () => {
  const dir = workdir({ claude: { reply: 'x' }, codex: { mode: 'exit' } });
  const run = (await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T' }, launch: { implementer: { provider: 'claude-cli', cwd: dir }, reviewer: { provider: 'codex-cli', cwd: dir } } })).body;
  await H.until((s) => s.runs.find((r) => r.id === run.id)?.status === 'failed', 10000);
  const R = (await H.api(`/api/runs/${run.id}`)).body;
  assert.equal(R.status, 'failed');
  const fail = R.history.find((h) => h.event === 'launch-failed');
  assert.match(fail.note, /reviewer \(codex-cli\) exited with 3/); assert.match(fail.note, /refusing to start/, 'the process output is shown');
  assert.equal(R.launch.reviewer.state, 'failed');
  const st = (await H.api('/api/state')).body;
  assert.ok(st.alerts.some((a) => a.runId === run.id && /could not start/.test(a.title)));
  // A sibling can fail before this fake process writes its args file. The launch record is authoritative.
  const cl = { pid: R.launch.implementer.pid, sessionId: R.launch.implementer.sessionUuid };
  assert.ok(cl.pid, 'the launch recorded a process to stop');
  assert.ok(await waitFor(() => !alive(cl.pid), 8000), 'the claude process the run launched was stopped');
  const claudeSession = st.sessions.find((s) => s.id === `claude:${cl.sessionId}`);
  assert.ok(!claudeSession || claudeSession.status === 'ended', 'no launched session is left live and unbound');
});

test('stopping a run while it starts stops what it launched', async () => {
  const dir = workdir({ claude: { reply: 'x' }, codex: { mode: 'silent' } });
  const run = (await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'T' }, launch: { implementer: { provider: 'claude-cli', cwd: dir }, reviewer: { provider: 'codex-cli', cwd: dir } } })).body;
  assert.ok(await waitFor(() => argsOf(dir, 'codex') && argsOf(dir, 'claude'), 5000));
  const r = await H.api(`/api/runs/${run.id}/stop`, {});
  assert.equal(r.body.status, 'stopped');
  assert.ok(await waitFor(() => !alive(argsOf(dir, 'codex').pid) && !alive(argsOf(dir, 'claude').pid), 8000), 'both processes are gone');
});

test('a launch that never registers times out; the run fails visibly and its processes are killed', async () => {
  const T = await startHub({ env: { ...ENV, AGENTHUB_LAUNCH_TIMEOUT_SECONDS: '2' } });
  try {
    const dir = workdir({ claude: { reply: 'x' }, codex: { mode: 'silent' } });
    const run = (await T.api('/api/runs', { flowId: 'implement-review', params: { task: 'T' }, launch: { implementer: { provider: 'claude-cli', cwd: dir }, reviewer: { provider: 'codex-cli', cwd: dir } } })).body;
    await T.until((s) => s.runs.find((r) => r.id === run.id)?.status === 'failed', 8000);
    const R = (await T.api(`/api/runs/${run.id}`)).body;
    assert.match(R.history.find((h) => h.event === 'launch-failed')?.note || '', /startup timed out: reviewer \(codex-cli, pid \d+\) sent no hook within 2 s/);
    assert.equal(R.launch.implementer.state, 'registered', 'the other role had registered');
    assert.ok(await waitFor(() => !alive(argsOf(dir, 'codex').pid) && !alive(argsOf(dir, 'claude').pid), 8000), 'both killed');
  } finally { await T.stop(); }
});

test('a hub restart during startup fails the run and stops its processes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-launch-restart-'));
  let T = await startHub({ home, env: { ...ENV, AGENTHUB_LAUNCH_TIMEOUT_SECONDS: '60' } });
  const dir = workdir({ claude: { reply: 'x' }, codex: { mode: 'silent' } });
  let run;
  try {
    run = (await T.api('/api/runs', { flowId: 'implement-review', params: { task: 'T' }, launch: { implementer: { provider: 'claude-cli', cwd: dir }, reviewer: { provider: 'codex-cli', cwd: dir } } })).body;
    assert.ok(await waitFor(() => argsOf(dir, 'codex'), 5000));
  } finally { await T.stop(); }
  T = await startHub({ home, env: { ...ENV, AGENTHUB_LAUNCH_TIMEOUT_SECONDS: '60' } });
  try {
    const R = (await T.api(`/api/runs/${run.id}`)).body;
    assert.equal(R.status, 'failed'); assert.match(R.history.find((h) => h.event === 'launch-failed').note, /hub restarted/);
    assert.ok(await waitFor(() => !alive(argsOf(dir, 'codex').pid), 8000), 'the silent codex process was stopped');
  } finally { await T.stop(); }
});

test('backwards compatible: bindings-only runs start immediately as before', async () => {
  await H.hook('claude', 'bc-1', 'SessionStart', { source: 'startup' });
  const r = await H.api('/api/runs', { flowId: 'review-only', bindings: { reviewer: 'claude:bc-1' } });
  assert.equal(r.status, 200); assert.equal(r.body.status, 'running'); assert.equal(r.body.launch, null);
  await H.api(`/api/runs/${r.body.id}/stop`, {});
  await H.hook('claude', 'bc-1', 'SessionEnd', { reason: 'other' });
});

test('a reply that arrives while its step prompt is still being delivered (codex queue not exited yet) is routed, not dropped', async () => {
  const dir = workdir({});
  const thread = 'q-rev-1';
  await H.hook('claude', 'q-imp-1', 'SessionStart', { source: 'startup', cwd: dir });
  await H.hook('codex', thread, 'SessionStart', { source: 'startup', cwd: dir });
  fs.writeFileSync(path.join(QUEUE_DIR, `block-${thread}`), '');
  const run = (await H.api('/api/runs', { flowId: 'implement-review', params: { task: 'Do the thing', maxRounds: 2 }, bindings: { implementer: 'claude:q-imp-1', reviewer: `codex:${thread}` } })).body;
  try {
    await H.hook('claude', 'q-imp-1', 'UserPromptSubmit', { prompt: 'go', cwd: dir }); // picks up the implement prompt
    await H.hook('claude', 'q-imp-1', 'Stop', { last_assistant_message: 'implemented it', cwd: dir });
    // the review prompt is handed to `codex queue`, which has delivered it but has not exited
    assert.ok(await waitFor(() => fs.existsSync(path.join(QUEUE_DIR, `queued-${thread}`)), 8000), 'codex queue was called');
    const queuedText = fs.readFileSync(path.join(QUEUE_DIR, `queued-${thread}`), 'utf8');
    assert.match(queuedText, /REVIEWER/);
    // The thread starts a turn with exactly the queued text before the command exits: that is its delivery.
    await H.hook('codex', thread, 'UserPromptSubmit', { prompt: queuedText, cwd: dir });
    await H.hook('codex', thread, 'Stop', { last_assistant_message: 'APPROVED fine', cwd: dir });
    let R = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R.step, 'review', 'still delivering: not routed yet');
    fs.rmSync(path.join(QUEUE_DIR, `block-${thread}`)); // the queue command exits
    assert.ok(await waitFor(async () => (await H.api(`/api/runs/${run.id}`)).body.status === 'done', 8000), 'the buffered reply was routed');
    R = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R.outcome, 'approved');
    assert.ok(R.history.some((h) => h.event === 'message' && h.role === 'reviewer' && h.message === 'APPROVED fine'));
    assert.match(H.log(), /routing it once that finishes/);
  } finally {
    fs.rmSync(path.join(QUEUE_DIR, `block-${thread}`), { force: true });
    await H.api(`/api/runs/${run.id}/stop`, {});
    await H.hook('claude', 'q-imp-1', 'SessionEnd', { reason: 'other' });
    await H.hook('codex', thread, 'SessionEnd', { reason: 'other' });
  }
});

test('codex sandbox: a configured mode that is not allowed is never inherited', async () => {
  const { normalizeLaunch, providers, launchCommand } = await import('../../server/transport/launch.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-cfg-'));
  const dir = workdir({});
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'sandbox_mode = "danger-full-access"\n[profiles.x]\nsandbox_mode = "read-only"\n');
  const p = providers({ home }).find((x) => x.id === 'codex-cli');
  assert.equal(p.configuredSandbox, 'danger-full-access');
  assert.equal(p.defaultSandbox, 'workspace-write', 'the default is an allowed mode, not "config"');
  const L = normalizeLaunch('reviewer', { provider: 'codex-cli', cwd: dir }, { home });
  assert.equal(L.sandbox, 'workspace-write');
  const argv = launchCommand(L, { launchId: 'x', prompt: 'p' }).args;
  assert.equal(argv[argv.indexOf('--sandbox') + 1], 'workspace-write', 'passed explicitly, so the config cannot widen it');
  assert.throws(() => normalizeLaunch('reviewer', { provider: 'codex-cli', cwd: dir, sandbox: 'config' }, { home }), /not allowed for hub-launched sessions/);
  assert.throws(() => normalizeLaunch('reviewer', { provider: 'codex-cli', cwd: dir, sandbox: 'danger-full-access' }, { home }), /not allowed/);
  // an allowed configured mode is used, and still passed explicitly
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'sandbox_mode = "read-only"\n');
  const R = normalizeLaunch('reviewer', { provider: 'codex-cli', cwd: dir, sandbox: 'config' }, { home });
  assert.equal(R.sandbox, 'read-only');
  assert.ok(launchCommand(R, { launchId: 'x', prompt: 'p' }).args.join(' ').includes('--sandbox read-only'));
});

test('launched comparison workers stay held through a slow check and survive their child runs ending', async () => {
  // The one-shot CLI of a launched worker is held in its child run and stays alive once that child has ended, until the
  // parent delivers its next instruction or ends; the in-process cases are in launched-children.test.mjs.
  const dirA = workdir({ claude: { reply: 'alternative A' } }), dirB = workdir({ claude: { reply: 'alternative B' } });
  await H.hook('claude', 'cmp-c', 'SessionStart', { source: 'startup' });
  const res = await H.api('/api/runs', { flowId: 'parallel-implementation', bindings: { coordinator: 'claude:cmp-c' }, launch: { worker1: { provider: 'claude-cli', cwd: dirA }, worker2: { provider: 'claude-cli', cwd: dirB } }, params: { task: 'Try two ways', testCommand: 'sleep 1' }, workers: [{}, {}] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const run = res.body;
  await H.until((s) => s.runs.find((r) => r.id === run.id)?.status === 'running', 20000);
  await H.hook('claude', 'cmp-c', 'UserPromptSubmit', { prompt: 'go' });
  await H.hook('claude', 'cmp-c', 'Stop', { last_assistant_message: 'Shared brief: build it two ways.' });
  const st = await H.until((s) => s.runs.find((r) => r.id === run.id)?.step === 'compare', 40000);
  const R = (await H.api(`/api/runs/${run.id}`)).body;
  assert.equal(R.step, 'compare', JSON.stringify(R.history.map((h) => `${h.event}:${h.note || ''}`)));
  const kids = st.runs.filter((r) => r.parentRunId === run.id);
  assert.equal(kids.length, 2);
  assert.ok(kids.every((k) => k.status === 'done' && k.outcome !== 'failed'), JSON.stringify(kids.map((k) => [k.status, k.outcome, k.history?.at(-1)?.note])));
  assert.ok(!R.launch.worker1.exit && !R.launch.worker2.exit, 'the worker processes are still alive after their child runs ended');
  for (const role of ['worker1', 'worker2']) assert.ok(st.hub.holds.includes(R.bindings[role]), `${role} stays held between steps: ${JSON.stringify(st.hub.holds)}`);
  await H.api(`/api/runs/${run.id}/stop`, {});
  assert.ok(await waitFor(async () => { const x = (await H.api(`/api/runs/${run.id}`)).body; return x.launch.worker1.exit && x.launch.worker2.exit; }), 'both worker processes exited once the run ended');
});

test('a timed-out specialist can resume from its parent launch and complete the same review exactly once', async () => {
  const dir = workdir({ codex: { reviewAfterResume: true } });
  for (const id of ['retry-impl','retry-correct']) await H.hook('claude', id, 'SessionStart', { cwd: dir });
  const result = await H.api('/api/runs', {
    flowId: 'specialist-review', bindings: { implementer: 'claude:retry-impl', correctness: 'claude:retry-correct' },
    launch: { tests: { provider: 'codex-cli', cwd: dir } },
    params: { task: 'Review', testCommand: 'true', reviewTimeoutMin: 0.035 },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const { id } = result.body;
  const parent = st => st.runs.find(r => r.id === id);
  try {
    await H.until(s => parent(s)?.status === 'running');
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', 'change');
    const sha = git('rev-parse', 'HEAD');
    const hook = (sid, event, extra) => H.hook('claude', sid, event, { cwd: dir, ...extra });
    await hook('retry-impl', 'UserPromptSubmit', { prompt: 'go' });
    await hook('retry-impl', 'Stop', { last_assistant_message: 'Ready to review' });
    await H.until(s => s.sessions.some(x => x.id === 'claude:retry-correct' && x.pendingCount));
    await hook('retry-correct', 'UserPromptSubmit', { prompt: 'review' });
    const approval = { schema: 'review.v1', subject: 'code', verdict: 'approve', summary: 'Ready to approve', items: [], notes: null, reviewedCommit: sha };
    await hook('retry-correct', 'Stop', { last_assistant_message: '```json\n' + JSON.stringify(approval) + '\n```' });
    const paused = parent(await H.until(s => parent(s)?.status === 'paused', 15000));
    assert.equal(paused.gate?.reviewers[1]?.status, 'timed-out', H.log().slice(-1600));
    const retry = await H.api(`/api/runs/${id}/gate`, { action: 'retry', since: paused.gate.since });
    assert.equal(retry.status, 200, retry.body.error);
    const st = await H.until(s => parent(s)?.status !== 'running', 12000);
    const done = parent(st);
    assert.equal(done.outcome, 'approved', H.log().slice(-1400));
    assert.equal(done.launch.tests.resumes, 1);
    assert.equal(argsOf(dir, 'codex').resume, done.bindings.tests.slice('codex:'.length));
    assert.equal(st.runs.filter(r => r.parentRunId === id && r.parentRole === 'correctness').length, 1);
    assert.ok(!st.alerts.some(a => st.runs.some(r => r.parentRunId === id && a.key === 'run-end:' + r.id && a.level === 'info')));
  } finally { await H.api(`/api/runs/${id}/stop`, {}); }
});
