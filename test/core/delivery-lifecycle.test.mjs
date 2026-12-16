// Delivery and turn-lifecycle regressions (docs/api.md: Delivery, Hooks): Codex queue receipts, late tool callbacks,
// failed turns, the READY and managed mailbox paths, background dispatch and retried hook events. Synthetic only:
// every CLI is a local shim, every hub is a disposable fixture under the test's own temporary directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHub, sleep, makeRepo } from '../helpers.mjs';
import { connectOutcome } from '../../server/core/turn-outcome.mjs';
import { processOutcome } from '../../server/transport/launch.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const QID = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';

/**
 * A `codex` shim: `codex queue` records its text (queued-<thread>) and counts calls, then follows mode-<thread>:
 * ok (default: print a queue id, exit 0), slow (the same after 650 ms), fail (exit 1), kill (killed by a signal
 * after submitting: no answer) or crash (kills the hub that ran it at once, like a crash while the command runs).
 * A `claude` shim: `--bg` prints job 11223344 (bg-job-<cwd name>: that job; bg-nojob-<cwd name>: no job id;
 * bg-fail-<cwd name>: exit 3). `-p` records its arguments and AGENTHUB_MANAGED_HOOK_SESSION (oneshot-<session id>);
 * with hold-oneshot present it then waits for release-<session id> and prints out-<session id>; it exits 0.
 */
function shims(dir) {
  const bin = path.join(dir, 'shim-bin'); const ctl = path.join(dir, 'shim-ctl');
  fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(ctl, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2); const ctl = ${JSON.stringify(ctl)};
if (args[0] !== 'queue') process.exit(1);
const thread = (args.find((a) => a.startsWith('--thread=')) || '').slice(9);
const text = (args.find((a) => a.startsWith('--message=')) || '').slice(10);
fs.writeFileSync(path.join(ctl, 'queued-' + thread), text);
fs.appendFileSync(path.join(ctl, 'calls-' + thread), 'x');
let mode = 'ok'; try { mode = fs.readFileSync(path.join(ctl, 'mode-' + thread), 'utf8').trim(); } catch {}
const ok = () => { process.stdout.write('Queued message ${QID} for thread ' + thread + '.\\n'); process.exit(0); };
if (mode === 'fail') { process.stderr.write('no thread ' + thread + '\\n'); process.exit(1); }
if (mode === 'kill') process.kill(process.pid, 'SIGKILL');
if (mode === 'crash') { process.kill(process.ppid, 'SIGKILL'); setTimeout(() => process.exit(0), 500); }
else if (mode === 'slow') setTimeout(ok, 650); else ok();
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
ctl="${ctl}"; n=$(basename "$PWD")
case " $* " in
  *" --bg "*)
    if [ -e "$ctl/bg-fail-$n" ]; then echo "login required" >&2; exit 3; fi
    if [ -e "$ctl/bg-nojob-$n" ]; then echo "started in the background"; exit 0; fi
    if [ -e "$ctl/bg-job-$n" ]; then echo "backgrounded · $(cat "$ctl/bg-job-$n")"; exit 0; fi
    echo "backgrounded · 11223344"; exit 0;;
  *" -p "*)
    sid=""; prev=""; for a in "$@"; do [ "$prev" = "--session-id" ] && sid="$a"; prev="$a"; done
    printf '%s\n%s\n' "\${AGENTHUB_MANAGED_HOOK_SESSION:-none}" "$*" > "$ctl/oneshot-$sid"
    if [ -e "$ctl/hold-oneshot" ]; then i=0; while [ ! -e "$ctl/release-$sid" ] && [ $i -lt 150 ]; do sleep 0.1; i=$((i+1)); done; [ -e "$ctl/out-$sid" ] && cat "$ctl/out-$sid"; fi
    exit 0;;
esac
exit 1
`, { mode: 0o755 });
  return { bin, ctl, mode: (thread, m) => fs.writeFileSync(path.join(ctl, `mode-${thread}`), m), queued: (thread) => { try { return fs.readFileSync(path.join(ctl, `queued-${thread}`), 'utf8'); } catch { return null; } }, calls: (thread) => { try { return fs.readFileSync(path.join(ctl, `calls-${thread}`), 'utf8').length; } catch { return 0; } } };
}

/** The test's scratch directory: removed after every hub started on it has stopped (after-hooks run in order). */
function scratch(t) {
  const sc = { tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-lifecycle-')), hubs: [] };
  t.after(async () => { for (const H of sc.hubs) await H.stop(); fs.rmSync(sc.tmp, { recursive: true, force: true }); });
  return sc;
}

async function hubWithShims(t, { env = {}, sc = scratch(t) } = {}) {
  const sh = shims(sc.tmp);
  // The shims first, then the helper's own stubs (test-bin: no installed `gh` or `codex` is ever run).
  const H = await startHub({ home: sc.tmp, env: { PATH: [sh.bin, path.join(sc.tmp, 'test-bin'), process.env.PATH || ''].join(path.delimiter), ...env } });
  sc.hubs.push(H);
  return { H, sh, tmp: sc.tmp, sc };
}

const waitFor = async (pred, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await pred()) return true; await sleep(40); } return !!(await pred()); };
const session = async (H, id) => (await H.api(`/api/sessions/${id}`)).body;
const run = async (H, id) => (await H.api(`/api/runs/${id}`)).body;
const hubMessages = (s) => s.messages.filter((m) => m.direction === 'in');

/**
 * ping-pong with its driver on a Codex thread: the kickoff prompt goes through `codex queue`; the driver's answer moves
 * the run to "b-turn". Starting a run answers once that first delivery returned, so the run is found in the state
 * while the command may still run.
 */
async function codexRun(H, dir, thread, partner, task = 'Do the thing') {
  if (!(await session(H, `codex:${thread}`)).id) await H.hook('codex', thread, 'SessionStart', { source: 'startup', cwd: dir });
  await H.hook('claude', partner, 'SessionStart', { source: 'startup', cwd: dir });
  const created = H.api('/api/runs', { flowId: 'ping-pong', params: { task, maxExchanges: 3 }, bindings: { a: `codex:${thread}`, b: `claude:${partner}` } });
  const st = await H.until((x) => x.runs.some((r) => r.bindings?.a === `codex:${thread}` && r.bindings?.b === `claude:${partner}`), 8000);
  const R = st.runs.find((r) => r.bindings?.a === `codex:${thread}` && r.bindings?.b === `claude:${partner}`);
  assert.ok(R, 'run created');
  return { id: R.id, created: created.then((r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; }) };
}

test('codex queue: a receipt, not a delivery; survives a restart; only a turn started with its exact text answers the step', async (t) => {
  const sc = scratch(t); const tmp = sc.tmp;
  let { H, sh } = await hubWithShims(t, { sc });
  const dir = makeRepo(path.join(tmp, 'repo'));
  const R = await codexRun(H, dir, 'cq-1', 'cq-rev-1');
  await R.created;
  assert.ok(await waitFor(() => sh.queued('cq-1')), 'codex queue was called');
  await waitFor(async () => hubMessages(await session(H, 'codex:cq-1')).some((m) => m.queueState === 'queued'));
  let s = await session(H, 'codex:cq-1');
  let m = hubMessages(s).at(-1);
  assert.equal(m.transport, 'codex-queue'); assert.equal(m.deliveredAt, undefined, 'a successful queue command alone is no delivery');
  assert.equal(m.queueState, 'queued'); assert.equal(m.queueId, QID); assert.ok(m.submittedAt);
  assert.equal(s.pendingCount, 1); assert.equal(s.codexQueuedCount, 1); assert.equal(s.outbox.length, 0, 'one copy: Codex holds it, not the outbox');
  assert.equal(s.status, 'idle', 'nothing runs yet');

  // Restart: the receipt (and what the messages show of it) survives.
  await H.stop();
  ({ H, sh } = await hubWithShims(t, { sc }));
  s = await session(H, 'codex:cq-1');
  m = hubMessages(s).at(-1);
  assert.deepEqual([m.transport, m.queueState, m.queueId, !!m.submittedAt, m.deliveredAt], ['codex-queue', 'queued', QID, true, undefined]);
  assert.equal(s.pendingCount, 1);
  const page = (await H.api('/api/sessions/codex:cq-1/messages')).body.items.find((x) => x.id === m.id);
  assert.deepEqual([page.queueState, page.queueId], ['queued', QID], 'the archive shows the receipt too');

  // A restarted thread runs an unrelated turn: it answers nothing.
  await H.hook('codex', 'cq-1', 'SessionStart', { source: 'resume', cwd: dir });
  await H.hook('codex', 'cq-1', 'UserPromptSubmit', { prompt: 'what is the weather', cwd: dir, turn_id: 'u1' });
  await H.hook('codex', 'cq-1', 'Stop', { last_assistant_message: 'sunny', cwd: dir, turn_id: 'u1' });
  await sleep(150);
  let r = await run(H, R.id);
  assert.equal(r.step, 'kickoff'); assert.ok(!r.history.some((h) => h.event === 'message'), 'the unrelated Stop is not routed');
  assert.match(H.log(), /waits in the Codex queue/);
  // The turn Codex starts with the queued text delivers it; its Stop answers the step.
  const rollout = path.join(tmp, 'rollout-cq-1.jsonl');
  const line = (type, payload) => `${JSON.stringify({ type, timestamp: new Date().toISOString(), payload })}\n`;
  const said = (role, text, extra = {}) => line('response_item', { type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }], ...extra });
  fs.writeFileSync(rollout, line('session_meta', { id: 'cq-1', cwd: dir }) + said('developer', 'You are Codex. Follow the sandbox rules.') + said('user', '<environment_context>\n  <cwd>/x</cwd>\n</environment_context>')
    + said('user', 'what is the weather') + said('user', sh.queued('cq-1')) + said('assistant', 'reading the code', { phase: 'commentary' }) + said('assistant', 'implemented it', { phase: 'final_answer' }));
  await H.hook('codex', 'cq-1', 'UserPromptSubmit', { prompt: sh.queued('cq-1'), cwd: dir, turn_id: 'q1', transcript_path: rollout });
  s = await session(H, 'codex:cq-1');
  m = hubMessages(s).at(-1);
  assert.ok(m.deliveredAt); assert.equal(m.queueState, 'started'); assert.equal(s.codexQueuedCount, 0);
  // That prompt echoes the hub's delivery: nobody typed it. A prompt someone typed carries no such mark.
  const prompts = s.messages.filter((x) => x.kind === 'user');
  assert.deepEqual(prompts.at(-1).meta?.queueEcho, { ids: [m.id], runIds: [R.id], stale: false });
  assert.equal(prompts.find((x) => x.text === 'what is the weather').meta?.queueEcho, undefined);
  // The drawer labels it from the receipt; developer instructions and the environment block are context, not replies or prompts.
  const tr = (await H.api('/api/sessions/codex:cq-1/transcript')).body.entries.map((e) => [e.role, e.kind, e.label || null, e.from || null, e.phase || null]);
  assert.deepEqual(tr.slice(1), [['developer', 'context', 'Developer instructions', null, null], ['user', 'context', 'Environment context', null, null],
    ['user', 'text', null, null, null], ['user', 'text', 'Queued delivery', 'hub', null], ['assistant', 'text', null, null, 'commentary'], ['assistant', 'text', null, null, 'final_answer']]);
  await H.hook('codex', 'cq-1', 'Stop', { last_assistant_message: 'implemented it', cwd: dir, turn_id: 'q1', transcript_path: rollout });
  assert.ok(await waitFor(async () => (await run(H, R.id)).step === 'b-turn'), 'routed to the partner');
  r = await run(H, R.id);
  assert.ok(r.history.some((h) => h.event === 'codex-queue-started'));
  assert.equal(sh.calls('cq-1'), 1, 'never sent twice');
  const archive = (await H.api(`/api/runs/${R.id}/transcript`)).body.items;
  assert.equal(archive.find(e => e.text === sh.queued('cq-1'))?.from, 'hub');
  assert.equal(archive.find(e => e.text === 'what is the weather')?.from, undefined);
  assert.equal(archive.find(e => e.text === 'reading the code')?.phase, 'commentary');
  // The run's archive holds the delivery and the reply once; the echo stays with the session.
  assert.ok(await waitFor(async () => (await H.api(`/api/runs/${R.id}/messages`)).body.items.some((x) => x.kind === 'assistant' && x.text === 'implemented it')));
  const runItems = (await H.api(`/api/runs/${R.id}/messages`)).body.items;
  assert.ok(!runItems.some((x) => x.kind === 'user' && x.text === sh.queued('cq-1')), JSON.stringify(runItems.map((x) => [x.kind, x.text.slice(0, 40)])));
  assert.equal(runItems.filter((x) => x.kind === 'partner' && x.id === m.id).length, 1, 'the delivery itself is the run\'s');
  assert.ok((await H.api('/api/sessions/codex:cq-1/messages')).body.items.some((x) => x.kind === 'user' && x.meta?.queueEcho));
  await H.api(`/api/runs/${R.id}/stop`, {});
});

test('codex queue: a turn that starts with the text before the command exits delivers it once (direct and unmute flush)', async (t) => {
  const { H, sh, tmp } = await hubWithShims(t);
  const dir = makeRepo(path.join(tmp, 'repo'));
  sh.mode('cq-2', 'slow');
  const R = await codexRun(H, dir, 'cq-2', 'cq-rev-2');
  assert.ok(await waitFor(() => sh.queued('cq-2'), 4000));
  // Early confirmation: the thread runs the text while `codex queue` has not answered yet.
  await H.hook('codex', 'cq-2', 'UserPromptSubmit', { prompt: sh.queued('cq-2'), cwd: dir, turn_id: 'e1' });
  await H.hook('codex', 'cq-2', 'Stop', { last_assistant_message: 'implemented early', cwd: dir, turn_id: 'e1' });
  await R.created;
  assert.ok(await waitFor(async () => (await run(H, R.id)).step === 'b-turn', 6000), 'the reply is routed once the command answers');
  const s = await session(H, 'codex:cq-2');
  assert.equal(hubMessages(s)[0].queueState, 'started'); assert.ok(hubMessages(s)[0].deliveredAt); assert.equal(s.codexQueuedCount, 0);
  await H.api(`/api/runs/${R.id}/stop`, {});

  // Unmute flush: the outbox is reserved for the queue, so a prompt during the command does not inject it again.
  await H.hook('codex', 'cq-3', 'SessionStart', { source: 'startup', cwd: dir });
  sh.mode('cq-3', 'slow');
  await H.api('/api/sessions/codex:cq-3/mute', { muted: true });
  assert.equal((await H.api('/api/sessions/codex:cq-3/send', { text: 'NOTE-WHILE-MUTED' })).body.transport, 'muted');
  const unmute = H.api('/api/sessions/codex:cq-3/mute', { muted: false });
  assert.ok(await waitFor(() => sh.queued('cq-3'), 4000));
  const typed = await H.hook('codex', 'cq-3', 'UserPromptSubmit', { prompt: 'typed by the user', cwd: dir, turn_id: 'x1' });
  assert.doesNotMatch(JSON.stringify(typed.body), /NOTE-WHILE-MUTED/, 'no duplicate injection while the queue command runs');
  await H.hook('codex', 'cq-3', 'Stop', { last_assistant_message: 'ok', cwd: dir, turn_id: 'x1' });
  assert.equal((await unmute).body.flushed, 'codex-queue');
  await H.hook('codex', 'cq-3', 'UserPromptSubmit', { prompt: sh.queued('cq-3'), cwd: dir, turn_id: 'x2' });
  const s3 = await session(H, 'codex:cq-3');
  assert.ok(hubMessages(s3).at(-1).deliveredAt); assert.equal(s3.outbox.length, 0); assert.equal(s3.pendingCount, 0); assert.equal(sh.calls('cq-3'), 1);
});

test('codex queue: stopping a run while its command runs warns that the message cannot be recalled; clean failure and uncertainty differ', async (t) => {
  const { H, sh, tmp } = await hubWithShims(t);
  const dir = makeRepo(path.join(tmp, 'repo'));
  sh.mode('cq-4', 'slow');
  const R = await codexRun(H, dir, 'cq-4', 'cq-rev-4');
  assert.ok(await waitFor(() => sh.queued('cq-4'), 4000));
  await H.api(`/api/runs/${R.id}/stop`, {});
  const st = (await H.api('/api/state')).body;
  assert.ok(st.alerts.some((a) => a.key === `codex-queue-ended:codex:cq-4:${R.id}` && /being submitted/.test(a.title)), 'warned while the command was still running');
  await R.created;
  assert.ok(await waitFor(async () => (await session(H, 'codex:cq-4')).codexQueued?.[0]?.state === 'queued'));

  // A command that reports failure keeps no receipt: the message waits in the outbox.
  await H.hook('codex', 'cq-5', 'SessionStart', { source: 'startup', cwd: dir });
  sh.mode('cq-5', 'fail');
  assert.equal((await H.api('/api/sessions/codex:cq-5/send', { text: 'after a failure' })).body.transport, 'outbox-next-prompt');
  let s = await session(H, 'codex:cq-5');
  assert.equal(s.codexQueuedCount, 0); assert.equal(s.outbox.length, 1); assert.equal(hubMessages(s).at(-1).transport, 'outbox-next-prompt');
  // A command that ended without an answer may have submitted: uncertain, never sent again.
  await H.hook('codex', 'cq-6', 'SessionStart', { source: 'startup', cwd: dir });
  sh.mode('cq-6', 'kill');
  assert.equal((await H.api('/api/sessions/codex:cq-6/send', { text: 'maybe queued' })).body.transport, 'codex-queue');
  s = await session(H, 'codex:cq-6');
  assert.equal(hubMessages(s).at(-1).queueState, 'uncertain'); assert.equal(hubMessages(s).at(-1).deliveredAt, undefined); assert.equal(s.outbox.length, 0);
  assert.ok((await H.api('/api/state')).body.alerts.some((a) => a.key?.startsWith('codex-queue-uncertain:codex:cq-6')));
  assert.equal((await H.api('/api/sessions/codex:cq-6/send', { text: 'second' })).body.transport, 'outbox-next-prompt', 'one native entry at a time');
  assert.equal(sh.calls('cq-6'), 1);
});

test('codex queue: a hub killed while the command runs restarts with the receipt uncertain and never sends it again (direct and unmute flush)', async (t) => {
  const sc = scratch(t);
  let { H, sh } = await hubWithShims(t, { sc });
  const dir = makeRepo(path.join(sc.tmp, 'repo'));
  const crash = async (start) => { const gone = new Promise((resolve) => H.child.once('exit', resolve)); start().catch(() => {}); await gone; };
  // Direct: the command kills the hub as soon as it starts (no shutdown flush, no debounced save).
  await H.hook('codex', 'cq-7', 'SessionStart', { source: 'startup', cwd: dir });
  sh.mode('cq-7', 'crash');
  await crash(() => H.api('/api/sessions/codex:cq-7/send', { text: 'DIRECT-NOTE' }));
  ({ H, sh } = await hubWithShims(t, { sc }));
  // Unmute flush: the muted outbox is reserved for the queue.
  await H.hook('codex', 'cq-8', 'SessionStart', { source: 'startup', cwd: dir });
  await H.api('/api/sessions/codex:cq-8/mute', { muted: true });
  assert.equal((await H.api('/api/sessions/codex:cq-8/send', { text: 'MUTED-NOTE' })).body.transport, 'muted');
  sh.mode('cq-8', 'crash');
  await crash(() => H.api('/api/sessions/codex:cq-8/mute', { muted: false }));
  ({ H, sh } = await hubWithShims(t, { sc }));

  const alerts = (await H.api('/api/state')).body.alerts;
  for (const [id, text] of [['cq-7', 'DIRECT-NOTE'], ['cq-8', 'MUTED-NOTE']]) {
    sh.mode(id, 'ok');
    const s = await session(H, `codex:${id}`);
    const m = hubMessages(s).find((x) => x.text === text);
    assert.ok(m, `${id}: the message survived`);
    assert.deepEqual([s.codexQueued?.[0]?.state, m.queueState, m.deliveredAt, s.outbox.length], ['uncertain', 'uncertain', undefined, 0], `${id}: reported uncertain, not owed again`);
    assert.ok(alerts.some((a) => a.key?.startsWith(`codex-queue-uncertain:codex:${id}:`) && /hub stopped/.test(a.detail)), `${id}: the owner is told`);
  }
  // Nothing sends it a second time: not an unmute, not an unrelated prompt; the turn Codex starts with it delivers it.
  await H.api('/api/sessions/codex:cq-8/mute', { muted: true });
  assert.equal((await H.api('/api/sessions/codex:cq-8/mute', { muted: false })).body.flushed ?? null, null);
  const typed = await H.hook('codex', 'cq-8', 'UserPromptSubmit', { prompt: 'unrelated', cwd: dir, turn_id: 'z1' });
  assert.doesNotMatch(JSON.stringify(typed.body), /MUTED-NOTE/);
  await H.hook('codex', 'cq-8', 'Stop', { last_assistant_message: 'ok', cwd: dir, turn_id: 'z1' });
  await H.hook('codex', 'cq-8', 'UserPromptSubmit', { prompt: sh.queued('cq-8'), cwd: dir, turn_id: 'z2' });
  assert.ok(hubMessages(await session(H, 'codex:cq-8')).find((x) => x.text === 'MUTED-NOTE').deliveredAt);
  assert.equal((await H.api('/api/sessions/codex:cq-7/send', { text: 'NEXT' })).body.transport, 'outbox-next-prompt', 'one native entry at a time');
  assert.deepEqual([sh.calls('cq-7'), sh.calls('cq-8')], [1, 1], 'each sent once');
});

test('codex queue: a thread reused by a new run never answers the new step with a cancelled entry, with or without a SessionStart', async (t) => {
  const { H, sh, tmp } = await hubWithShims(t);
  const dir = makeRepo(path.join(tmp, 'repo'));
  for (const [thread, restart] of [['cq-9', true], ['cq-10', false]]) {
    const A = await codexRun(H, dir, thread, `${thread}-pa`, 'ALPHA task');
    await A.created;
    assert.ok(await waitFor(async () => (await session(H, `codex:${thread}`)).codexQueued?.[0]?.state === 'queued'));
    const alpha = sh.queued(thread);
    await H.api(`/api/runs/${A.id}/stop`, {});
    // Run B binds the same thread: its step waits in the outbox behind the entry Codex still holds.
    const B = await codexRun(H, dir, thread, `${thread}-pb`, 'DELTA task');
    await B.created;
    let s = await session(H, `codex:${thread}`);
    assert.equal(s.outbox.length, 1); assert.match(s.outbox[0].text, /DELTA task/); assert.equal(sh.calls(thread), 1);
    if (restart) {
      await sleep(3100); // past the duplicate window of the thread's first SessionStart (a resume comes later in practice)
      const st = await H.hook('codex', thread, 'SessionStart', { source: 'resume', cwd: dir });
      assert.doesNotMatch(JSON.stringify(st.body), /DELTA task/, 'not mixed into the start of the thread that runs the old entry');
    }
    // Codex runs the cancelled entry: its prompt gets no new input and its reply answers nothing.
    const ups = await H.hook('codex', thread, 'UserPromptSubmit', { prompt: alpha, cwd: dir, turn_id: `${thread}-a` });
    assert.doesNotMatch(JSON.stringify(ups.body), /DELTA task/);
    const stop = await H.hook('codex', thread, 'Stop', { last_assistant_message: 'ALPHA reply', cwd: dir, turn_id: `${thread}-a` });
    await sleep(150);
    // Both stay in the session, marked: the cancelled entry's echo and the reply to it.
    s = await session(H, `codex:${thread}`);
    assert.deepEqual(s.messages.findLast((x) => x.kind === 'user').meta?.queueEcho?.stale, true);
    assert.deepEqual(s.messages.findLast((x) => x.kind === 'user').meta.queueEcho.runIds, [A.id]);
    assert.deepEqual(s.messages.findLast((x) => x.kind === 'assistant').meta?.lateQueued, { live: [] });
    let r = await run(H, B.id);
    assert.equal(r.step, 'kickoff', 'the old reply is not the answer to the new step');
    assert.ok(!r.history.some((h) => h.event === 'message' && /ALPHA reply/.test(JSON.stringify(h))));
    // The new step goes as that Stop's continuation; the reply to it answers.
    assert.equal(stop.body.decision, 'block'); assert.match(stop.body.reason, /DELTA task/);
    await H.hook('codex', thread, 'Stop', { last_assistant_message: 'DELTA reply', cwd: dir, turn_id: `${thread}-a` });
    assert.ok(await waitFor(async () => (await run(H, B.id)).step === 'b-turn'), 'routed after the real answer');
    r = await run(H, B.id);
    assert.ok(JSON.stringify(r.history).includes('DELTA reply') && !JSON.stringify(r.history).includes('ALPHA reply'));
    // Neither run's archive shows the cancelled prompt as a new prompt or the reply to it as its latest reply.
    assert.ok(await waitFor(async () => (await H.api(`/api/runs/${B.id}/messages`)).body.items.some((x) => x.kind === 'assistant' && x.text === 'DELTA reply')));
    for (const id of [A.id, B.id]) {
      const items = (await H.api(`/api/runs/${id}/messages`)).body.items;
      assert.ok(!items.some((x) => x.text === 'ALPHA reply' || (x.kind === 'user' && x.text === alpha)), `run ${id}: ${JSON.stringify(items.map((x) => [x.kind, x.text.slice(0, 30)]))}`);
    }
    const kept = (await H.api(`/api/sessions/codex:${thread}/messages`)).body.items;
    assert.ok(kept.some((x) => x.text === 'ALPHA reply' && x.meta?.lateQueued) && kept.some((x) => x.text === alpha && x.meta?.queueEcho?.stale));
    await H.api(`/api/runs/${B.id}/stop`, {});
  }
  // The new step already went out as an unrelated turn's continuation when Codex runs the cancelled entry: still not its answer.
  const A = await codexRun(H, dir, 'cq-11', 'cq-11-pa', 'ALPHA task');
  await A.created;
  assert.ok(await waitFor(async () => (await session(H, 'codex:cq-11')).codexQueued?.[0]?.state === 'queued'));
  const alpha = sh.queued('cq-11');
  await H.api(`/api/runs/${A.id}/stop`, {});
  const B = await codexRun(H, dir, 'cq-11', 'cq-11-pb', 'DELTA task');
  await B.created;
  const typed = await H.hook('codex', 'cq-11', 'UserPromptSubmit', { prompt: 'hello', cwd: dir, turn_id: 'u1' });
  assert.doesNotMatch(JSON.stringify(typed.body), /DELTA task/, 'not mixed into an unrelated prompt while the entry is pending');
  const cont = await H.hook('codex', 'cq-11', 'Stop', { last_assistant_message: 'hi', cwd: dir, turn_id: 'u1' });
  assert.match(cont.body.reason || '', /DELTA task/, 'it goes as that Stop\'s continuation');
  // Its progress, like its reply, is the session's: the transcript says what the old entry's turn did.
  const rollout = path.join(tmp, 'rollout-cq-11.jsonl');
  const at = (ms) => new Date(Date.now() + ms).toISOString();
  fs.writeFileSync(rollout, `${JSON.stringify({ type: 'session_meta', timestamp: at(0), payload: { id: 'cq-11', cwd: dir } })}\n`);
  await H.hook('codex', 'cq-11', 'UserPromptSubmit', { prompt: alpha, cwd: dir, turn_id: 'u2', transcript_path: rollout });
  const said = (role, text, phase) => JSON.stringify({ type: 'response_item', timestamp: at(0),
    payload: { type: 'message', role, content: [{ text }], phase } }) + '\n';
  fs.appendFileSync(rollout, said('user', alpha));
  await H.hook('codex', 'cq-11', 'PostToolUse', { turn_id: 'u2', cwd: dir, tool_name: 'Read', tool_use_id: 'old', tool_input: { file_path: 'ALPHA.md' }, transcript_path: rollout });
  fs.appendFileSync(rollout, `${JSON.stringify({ type: 'response_item', timestamp: at(50), payload: { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'ALPHA progress' }] } })}\n`);
  fs.appendFileSync(rollout, said('assistant', 'ALPHA reply', 'final_answer'));
  await H.hook('codex', 'cq-11', 'Stop', { last_assistant_message: 'ALPHA reply', cwd: dir, turn_id: 'u2', transcript_path: rollout });
  await sleep(150);
  const r = await run(H, B.id);
  assert.equal(r.step, 'kickoff'); assert.ok(!JSON.stringify(r.history).includes('ALPHA reply'));
  assert.ok(await waitFor(async () => (await H.api('/api/sessions/codex:cq-11/messages')).body.items.some((x) => x.kind === 'progress' && x.text === 'ALPHA progress' && x.meta?.lateQueued)), 'kept in the session');
  const bItems = (await H.api(`/api/runs/${B.id}/messages`)).body.items;
  assert.ok(!bItems.some((x) => x.text === 'ALPHA reply' || x.text === 'ALPHA progress'), 'neither is the run\'s');
  assert.ok(!bItems.some(x => x.meta?.id === 'old'));
  // A continuation can reuse the same native turn. It belongs to the new run.
  fs.appendFileSync(rollout, said('user', '<hook_prompt hook_run_id="stop:1">DELTA</hook_prompt>') + said('assistant', 'DELTA progress', 'commentary'));
  await H.hook('codex', 'cq-11', 'PreToolUse', { turn_id: 'u2', cwd: dir, tool_name: 'Read', tool_use_id: 'new', transcript_path: rollout });
  const archived = (await H.api(`/api/runs/${B.id}/transcript`)).body.items;
  assert.ok(!archived.some(e => e.text.includes('ALPHA')), 'late queue entries stay with the session');
  assert.equal(archived.find(e => e.text.includes('hook_prompt'))?.label, 'Hook input');
  assert.equal(archived.find(e => e.text === 'DELTA progress')?.phase, 'commentary');
  assert.match(H.log(), /ran an older Codex queue entry this run is not owed; not routed/);
  await H.api(`/api/runs/${B.id}/stop`, {});
});

test('late tool callbacks never revive a turn that ended (Stop, Interrupt, StopFailure, SessionEnd); a real new turn does', async (t) => {
  const { H, tmp } = await hubWithShims(t);
  // Registration through a tool event: a session first seen mid-turn is working.
  await H.hook('claude', 'reg-1', 'PostToolUse', { tool_name: 'Read', tool_use_id: 'r0' });
  assert.equal((await session(H, 'claude:reg-1')).status, 'working');
  for (const agent of ['claude', 'codex']) for (const withTurn of [false, true]) {
    const sid = `late-${agent}-${withTurn ? 'id' : 'none'}`;
    const turn = (id) => (withTurn ? { turn_id: id } : {});
    const late = async (n, extra = {}) => H.hook(agent, sid, 'PostToolUse', { tool_name: 'Read', tool_use_id: `late-${n}`, ...extra });
    await H.hook(agent, sid, 'SessionStart', { source: 'startup' });
    await H.hook(agent, sid, 'UserPromptSubmit', { prompt: 'one', ...turn('t1') });
    await H.hook(agent, sid, 'Stop', { last_assistant_message: 'done', ...turn('t1') });
    await late(1, turn('t1'));
    assert.equal((await session(H, `${agent}:${sid}`)).status, 'idle', `${sid}: after Stop`);
    // A held-free continuation: a message queued during the turn goes out at its Stop and the agent goes on.
    await H.hook(agent, sid, 'UserPromptSubmit', { prompt: 'two', ...turn('t2') });
    await H.api(`/api/sessions/${agent}:${sid}/send`, { text: 'one more thing' });
    const cont = await H.hook(agent, sid, 'Stop', { last_assistant_message: 'partial', ...turn('t2') });
    assert.equal(cont.body.decision, 'block');
    await late(2, turn('t2'));
    assert.equal((await session(H, `${agent}:${sid}`)).status, 'working', `${sid}: the continuation is a live turn`);
    await H.hook(agent, sid, 'Interrupt', turn('t2'));
    await late(3, turn('t2'));
    assert.equal((await session(H, `${agent}:${sid}`)).status, 'idle', `${sid}: after Interrupt`);
    if (agent === 'claude') {
      await H.hook(agent, sid, 'UserPromptSubmit', { prompt: 'three', ...turn('t3') });
      await H.hook(agent, sid, 'StopFailure', { error: 'rate_limit', error_details: 'synthetic 429', ...turn('t3') });
      let s = await session(H, `${agent}:${sid}`);
      assert.equal(s.status, 'idle'); assert.equal(s.attention?.type, 'turn_failed'); assert.equal(s.lastFailure.error, 'rate_limit');
      await late(4, turn('t3'));
      s = await session(H, `${agent}:${sid}`);
      assert.equal(s.status, 'idle'); assert.equal(s.attention?.type, 'turn_failed', 'the failure stays visible');
    }
    await H.hook(agent, sid, 'SessionEnd', { reason: 'other' });
    const ended = await session(H, `${agent}:${sid}`);
    await late(5, turn('t9')); await late(6);
    const s = await session(H, `${agent}:${sid}`);
    assert.deepEqual([s.status, s.endedAt, s.endReason], ['ended', ended.endedAt, 'other'], `${sid}: after SessionEnd`);
    assert.equal(s.messages.filter((x) => x.kind === 'tool' && x.meta?.late).length, agent === 'claude' ? 5 : 4, 'late callbacks are still recorded');
    // A resumed session starts a real turn again.
    await H.hook(agent, sid, 'SessionStart', { source: 'resume' });
    await H.hook(agent, sid, 'UserPromptSubmit', { prompt: 'again', ...turn('t10') });
    await late(7, turn('t10'));
    assert.equal((await session(H, `${agent}:${sid}`)).status, 'working');
  }
  // Compaction happens inside a turn: the session stays working.
  await H.hook('claude', 'compact-1', 'SessionStart', { source: 'startup' });
  await H.hook('claude', 'compact-1', 'UserPromptSubmit', { prompt: 'long task' });
  await H.hook('claude', 'compact-1', 'SessionStart', { source: 'compact' });
  assert.equal((await session(H, 'claude:compact-1')).status, 'working');
});

test('a provider error in a working Codex transcript ends its turn; process output and connect evidence are read, not exit codes', async (t) => {
  const { H, tmp } = await hubWithShims(t);
  const tid = '01990000-aaaa-4bbb-8ccc-000000000001';
  const rollout = path.join(tmp, `rollout-${tid}.jsonl`);
  const line = (type, payload, ts = new Date().toISOString()) => `${JSON.stringify({ timestamp: ts, type, payload })}\n`;
  fs.writeFileSync(rollout, line('session_meta', { id: tid, cwd: tmp, source: 'cli' }, new Date(Date.now() - 60_000).toISOString()));
  await H.hook('codex', tid, 'SessionStart', { source: 'startup', transcript_path: rollout });
  await H.hook('codex', tid, 'UserPromptSubmit', { prompt: 'go', transcript_path: rollout, turn_id: 'f1' });
  await sleep(50);
  fs.appendFileSync(rollout, line('event_msg', { type: 'error', message: 'unexpected status 400 Bad Request' }));
  assert.ok(await waitFor(async () => (await session(H, `codex:${tid}`)).attention?.type === 'turn_failed', 6000), 'Codex writes no Stop for a failed turn');
  const s = await session(H, `codex:${tid}`);
  assert.equal(s.status, 'idle'); assert.match(s.lastFailure.details, /400/); assert.equal(s.lastFailure.source, 'transcript');

  // Launched CLIs: the JSON output, not the exit status, says how the last turn ended.
  const log = (lines) => { const f = path.join(tmp, `out-${Math.random().toString(16).slice(2)}.log`); fs.writeFileSync(f, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')); return f; };
  assert.deepEqual(processOutcome(log([{ type: 'system' }, { type: 'result', subtype: 'success', is_error: true, result: 'API Error: 400', permission_denials: [] }])), { error: 'api_error', details: 'API Error: 400', denials: [] });
  assert.deepEqual(processOutcome(log([{ type: 'result', subtype: 'success', is_error: false, result: 'ok', permission_denials: [{ tool_name: 'mcp__agenthub__agenthub_session_connect' }] }])), { error: null, details: null, denials: ['mcp__agenthub__agenthub_session_connect'] });
  assert.equal(processOutcome(log(['not json', { type: 'turn.started' }, { type: 'turn.failed', error: { message: 'stream disconnected' } }])).details, 'stream disconnected');
  assert.equal(processOutcome(log([{ type: 'turn.failed', error: { message: 'x' } }, { type: 'turn.completed' }])).error, null, 'a later turn completed');

  // A role that did not verify its connection: denied, failed, never called, or its turn failed.
  const claudeLog = path.join(tmp, 'claude.jsonl');
  const at = new Date().toISOString();
  fs.writeFileSync(claudeLog, [
    { type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id: 'c1', name: 'mcp__agenthub__agenthub_session_connect', input: {} }] } },
    { type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'c1', is_error: true, content: "Claude requested permissions to use mcp__agenthub__agenthub_session_connect, but you haven't granted it yet." }] } },
  ].map((x) => JSON.stringify(x)).join('\n'));
  assert.equal(connectOutcome({ agent: 'claude', turns: 1, transcriptPath: claudeLog, turnStartedAt: Date.now() - 5000 }).kind, 'permission-denied');
  const codexLog = path.join(tmp, 'codex.jsonl');
  fs.writeFileSync(codexLog, [line('response_item', { type: 'function_call', name: 'mcp__agenthub__agenthub_session_connect', call_id: 'k1', arguments: '{}' }), line('response_item', { type: 'function_call_output', call_id: 'k1', output: 'tool call error: connection closed' })].join(''));
  assert.equal(connectOutcome({ agent: 'codex', turns: 1, transcriptPath: codexLog, turnStartedAt: Date.now() - 5000 }).kind, 'tool-error');
  fs.writeFileSync(codexLog, line('response_item', { type: 'function_call', name: 'agenthub_session_connect', call_id: 'k2', arguments: '{}' }) + line('response_item', { type: 'function_call_output', call_id: 'k2', output: 'user rejected the MCP tool call (approval unavailable)' }));
  assert.equal(connectOutcome({ agent: 'codex', turns: 1, transcriptPath: codexLog, turnStartedAt: Date.now() - 5000 }).kind, 'permission-denied');
  assert.equal(connectOutcome({ agent: 'codex', turns: 1, transcriptPath: path.join(tmp, 'none.jsonl') }).kind, 'not-enrolled');
  assert.equal(connectOutcome({ agent: 'claude', turns: 2, lastFailure: { turn: 2, error: 'overloaded' } }).kind, 'turn-failed');
  assert.equal(connectOutcome({ agent: 'claude', turns: 2, lastFailure: { turn: 1, error: 'old' }, lastTurnFacts: { permission: 'permission_prompt', unfinishedTools: [] } }, { calls: [] }).kind, 'permission-denied');
});

test('mailbox: nothing is taken during a launched READY turn; a managed one-shot poller ends at its last Stop', async (t) => {
  const { H, tmp } = await hubWithShims(t);
  const dir = makeRepo(path.join(tmp, 'repo'));
  execFileSync('git', ['checkout', '-q', '-b', 'feat/x'], { cwd: dir }); // review-only reviews a feature branch
  const c2 = (await H.api('/api/runs', { flowId: 'review-only', launch: { reviewer: { provider: 'claude-desktop', cwd: dir } } })).body;
  const prompt2 = new URL(c2.launch.reviewer.url).searchParams.get('q');
  await H.hook('claude', 'ready-2', 'SessionStart', { source: 'startup', cwd: dir });
  // The poller started at SessionStart polls while the session is idle, before its READY prompt was even submitted.
  const early = H.api('/mailbox/claude%3Aready-2?wait=600');
  await H.hook('claude', 'ready-2', 'UserPromptSubmit', { prompt: prompt2, cwd: dir });
  assert.ok(await waitFor(async () => (await session(H, 'claude:ready-2')).outbox?.length > 0, 8000));
  const readyStop = await H.hook('claude', 'ready-2', 'Stop', { last_assistant_message: 'READY', cwd: dir });
  assert.equal(readyStop.body.decision, 'block', 'the READY Stop carries the first instruction');
  assert.notEqual((await early).status, 200, 'the early poll did not steal the instruction');
  // A fresh poll right after registration (idle, before READY) is not given the instruction either.
  const c3 = (await H.api('/api/runs', { flowId: 'review-only', launch: { reviewer: { provider: 'claude-desktop', cwd: dir } } })).body;
  await H.hook('claude', 'ready-3', 'SessionStart', { source: 'startup', cwd: dir });
  await H.hook('claude', 'ready-3', 'UserPromptSubmit', { prompt: new URL(c3.launch.reviewer.url).searchParams.get('q'), cwd: dir });
  assert.ok(await waitFor(async () => (await session(H, 'claude:ready-3')).outbox?.length > 0, 8000));
  await H.hook('claude', 'ready-3', 'Interrupt', {}); // idle again, READY still not given
  assert.equal((await H.api('/mailbox/claude%3Aready-3?wait=200')).status, 204);
  assert.equal((await session(H, 'claude:ready-3')).outbox.length, 1);
  for (const id of [c2.id, c3.id]) await H.api(`/api/runs/${id}/stop`, {});

  // Managed one-shot: once a Stop returns without a continuation, its poller is told to end (and new ones too).
  await H.hook('claude', 'mg-1', 'SessionStart', { source: 'startup' });
  await H.hook('claude', 'mg-1', 'UserPromptSubmit', { prompt: 'go' });
  const waiting = H.api('/mailbox/claude%3Amg-1?wait=5000&managed=1');
  await sleep(100);
  const t0 = Date.now();
  await H.hook('claude', 'mg-1', 'Stop', { last_assistant_message: 'done' });
  const w = await waiting;
  assert.deepEqual([w.status, w.body.final], [410, true]); assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual([(await H.api('/mailbox/claude%3Amg-1?wait=5000&managed=1')).status], [410]);
  assert.equal((await H.api('/mailbox/claude%3Amg-1?wait=100')).status, 204, 'an interactive poller keeps waiting');
  // The poller script exits at once on that answer (not after its startup grace).
  const started = Date.now();
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'hooks', 'mailbox.mjs'), 'claude', '--managed'], { env: { ...process.env, AGENTHUB_URL: H.base } });
    p.on('exit', resolve); p.stdin.end(JSON.stringify({ session_id: 'mg-1', hook_event_name: 'Stop' }));
  });
  assert.equal(code, 0); assert.ok(Date.now() - started < 5000, `exited after ${Date.now() - started} ms`);
});

test('claude --bg: a clean launcher exit is a handoff matched by its job id; the folder counts only without one; failures are reported', async (t) => {
  const { H, tmp, sh } = await hubWithShims(t, { env: { AGENTHUB_BG_START_TIMEOUT_MS: '1500' } });
  const repos = ['bg-ok', 'bg-silent', 'bg-fail', 'bg-nojob'].map((n) => makeRepo(path.join(tmp, n)));
  fs.writeFileSync(path.join(H.fakeHome, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(repos.map((r) => [fs.realpathSync(r), { hasTrustDialogAccepted: true }])) }));
  fs.writeFileSync(path.join(sh.ctl, 'bg-job-bg-silent'), 'aabbccdd');
  fs.writeFileSync(path.join(sh.ctl, 'bg-fail-bg-fail'), '');
  fs.writeFileSync(path.join(sh.ctl, 'bg-nojob-bg-nojob'), '');
  // A session that existed before the dispatch, in the folder of the one that prints no job id.
  await H.hook('claude', 'old-0000-in-nojob', 'SessionStart', { source: 'startup', cwd: repos[3] });
  const spawnIn = (cwd) => H.api('/api/spawn', { agent: 'claude', cwd, prompt: 'work', background: true });
  const [ok, silent, failed, nojob] = [await spawnIn(repos[0]), await spawnIn(repos[1]), await spawnIn(repos[2]), await spawnIn(repos[3])];
  for (const r of [ok, silent, failed, nojob]) assert.equal(r.status, 200, JSON.stringify(r.body));
  await sleep(300); // the launchers have exited
  // Unrelated sessions in the dispatched folders do not count where a job id is known.
  await H.hook('claude', '99775511-2222-4333-8444-555555555555', 'SessionStart', { source: 'startup', cwd: repos[0] });
  await H.hook('claude', '99775512-2222-4333-8444-555555555555', 'SessionStart', { source: 'startup', cwd: repos[1] });
  // Without a job id: a stale callback of the older session and a new session elsewhere do not count; a new one there does.
  await H.hook('claude', 'old-0000-in-nojob', 'PostToolUse', { tool_name: 'Read', tool_use_id: 'late', cwd: repos[3] });
  await H.hook('claude', 'elsewhere-new', 'SessionStart', { source: 'startup', cwd: repos[2] });
  await H.hook('claude', 'nojob-new', 'SessionStart', { source: 'startup', cwd: repos[3] });
  await H.hook('claude', '11223344-2222-4333-8444-555555555555', 'SessionStart', { source: 'startup', cwd: repos[0] });
  await sleep(1800);
  const st = (await H.api('/api/state')).body;
  const keys = st.alerts.map((a) => a.key);
  assert.ok(!keys.includes(`spawn-exit:${ok.body.pid}`) && !keys.includes(`spawn-bg-start:${ok.body.pid}`), 'the healthy dispatch raised nothing');
  assert.ok(keys.includes(`spawn-bg-start:${silent.body.pid}`), 'an unrelated session in its folder did not count');
  assert.match(st.alerts.find((a) => a.key === `spawn-bg-start:${silent.body.pid}`).detail, /job aabbccdd/);
  assert.ok(!keys.includes(`spawn-bg-start:${nojob.body.pid}`), 'without a job id, the new session in its folder counts');
  assert.ok(!keys.includes(`spawn-exit:${silent.body.pid}`) && !keys.includes(`spawn-exit:${nojob.body.pid}`));
  assert.ok(keys.includes(`spawn-exit:${failed.body.pid}`), 'a nonzero launcher exit is still reported');
  assert.ok(!keys.includes(`spawn-bg-start:${failed.body.pid}`), 'reported once');
  const log = H.log();
  assert.match(log, /claude:11223344-2222-4333-8444-555555555555 started \(dispatched by pid \d+, matched by job id\)/);
  assert.match(log, /claude:nojob-new started \(dispatched by pid \d+, matched by folder\)/);
  assert.doesNotMatch(log, /claude:(99775511|99775512|old-0000|elsewhere)[^ ]* started/);
});

test('claude -p through /api/spawn is managed: its own session id, managed hooks and env; its poller ends at its last Stop', async (t) => {
  const { H, tmp, sh } = await hubWithShims(t);
  const dir = makeRepo(path.join(tmp, 'oneshot'));
  const r = await H.api('/api/spawn', { agent: 'claude', cwd: dir, prompt: 'work', background: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sid = r.body.sessionId;
  assert.match(sid, /^[0-9a-f-]{36}$/); assert.ok(r.body.oneShot);
  assert.ok(await waitFor(() => fs.existsSync(path.join(sh.ctl, `oneshot-${sid}`))));
  const [env, args] = fs.readFileSync(path.join(sh.ctl, `oneshot-${sid}`), 'utf8').split('\n');
  assert.equal(env, sid, 'the user-level hooks stand aside for this session');
  assert.match(args, new RegExp(`--session-id ${sid}`)); assert.match(args, /mailbox\.mjs\\?" claude --managed/); assert.match(args, /hook-client\.mjs\\?" claude --managed/);
  // Its managed poller is told to end at the Stop that has no continuation.
  await H.hook('claude', sid, 'SessionStart', { source: 'startup', cwd: dir });
  await H.hook('claude', sid, 'UserPromptSubmit', { prompt: 'work', cwd: dir });
  const poll = H.api(`/mailbox/claude%3A${sid}?wait=20000&managed=1`);
  await sleep(100);
  const t0 = Date.now();
  await H.hook('claude', sid, 'Stop', { last_assistant_message: 'done', cwd: dir });
  const w = await poll;
  assert.deepEqual([w.status, w.body.final], [410, true]); assert.ok(Date.now() - t0 < 2000);
  // `--bg` keeps its interactive mailbox.
  fs.writeFileSync(path.join(H.fakeHome, '.claude.json'), JSON.stringify({ projects: { [fs.realpathSync(dir)]: { hasTrustDialogAccepted: true } } }));
  const bg = await H.api('/api/spawn', { agent: 'claude', cwd: dir, prompt: 'work', background: true });
  assert.equal(bg.body.sessionId, undefined); assert.doesNotMatch(bg.body.command, /--managed/);
  // Effort is checked like a launch's (per model for Codex, from its cache) and passed on, never dropped.
  const levels = (l) => l.map((effort) => ({ effort }));
  fs.writeFileSync(path.join(H.fakeHome, '.codex', 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'gpt-6.3-astra', visibility: 'list', supported_reasoning_levels: levels(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) },
    { slug: 'gpt-5.5', visibility: 'list', supported_reasoning_levels: levels(['low', 'medium', 'high', 'xhigh']) }] }));
  const xh = await H.api('/api/spawn', { agent: 'claude', cwd: dir, prompt: 'work', background: false, effort: 'xhigh' });
  assert.equal(xh.body.effort, 'xhigh');
  assert.ok(await waitFor(() => fs.existsSync(path.join(sh.ctl, `oneshot-${xh.body.sessionId}`))));
  assert.match(fs.readFileSync(path.join(sh.ctl, `oneshot-${xh.body.sessionId}`), 'utf8').split('\n')[1], / --effort xhigh /);
  assert.match((await H.api('/api/spawn', { agent: 'claude', cwd: dir, prompt: 'work', effort: 'max' })).body.command, / --effort max --bg /);
  const cx = await H.api('/api/spawn', { agent: 'codex', cwd: dir, prompt: 'work', model: 'gpt-6.3-astra', effort: 'max' });
  assert.equal(cx.status, 200, JSON.stringify(cx.body)); assert.match(cx.body.command, /model_reasoning_effort="max"/);
  for (const [model, effort, why] of [['gpt-5.5', 'max', /effort must be one of low, medium, high, xhigh for gpt-5\.5/], ['gpt-6.3-astra', 'ultra', /ultra is a Codex mode/], [undefined, 'max', /effort must be one of low, medium, high, xhigh$/]]) {
    const no = await H.api('/api/spawn', { agent: 'codex', cwd: dir, prompt: 'work', model, effort });
    assert.equal(no.status, 400); assert.match(no.body.error, why);
  }
  assert.equal((await H.api('/api/spawn', { agent: 'claude', cwd: dir, prompt: 'work', background: false, effort: 'bogus' })).status, 400);
});

test('a hook event retried with the same id is handled once; client-reported drops are visible', async (t) => {
  const { H, tmp } = await hubWithShims(t);
  await H.hook('claude', 'ev-1', 'SessionStart', { source: 'startup' });
  await H.hook('claude', 'ev-1', 'UserPromptSubmit', { prompt: 'go' });
  const ev = { tool_name: 'Read', tool_use_id: 'once', hub_event_id: '7c1d4a52-1111-4222-8333-944455556666' };
  const [a, b] = await Promise.all([H.hook('claude', 'ev-1', 'PostToolUse', ev), H.hook('claude', 'ev-1', 'PostToolUse', ev)]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  await H.hook('claude', 'ev-1', 'PostToolUse', ev);
  await H.hook('claude', 'ev-1', 'PostToolUse', { tool_name: 'Read', tool_use_id: 'twice' });
  assert.equal((await session(H, 'claude:ev-1')).toolCalls, 2);
  // The id is bound to the provider, the session and the event: reused for anything else, it is refused, not answered from the cache.
  const other = await H.hook('claude', 'ev-1', 'PostToolUse', { ...ev, tool_use_id: 'another' });
  assert.deepEqual([other.status, other.body.code], [409, 'event_id_reused']);
  assert.equal((await H.hook('claude', 'ev-1b', 'PostToolUse', ev)).status, 200, 'another session may use the same id');
  assert.equal((await H.hook('codex', 'ev-1', 'PostToolUse', ev)).status, 200, 'so may another provider');
  assert.equal((await session(H, 'claude:ev-1')).toolCalls, 2);
  // Drops reported with an event count once, however often that event is retried.
  const drops = { session_id: 'ev-2', hook_event_name: 'SessionStart', source: 'startup', hub_event_id: '7c1d4a52-1111-4222-8333-944455557777', hub_dropped: [{ event: 'PostToolUse', agent: 'codex', at: Date.now(), code: 'ECONNRESET' }, { event: 'Stop', agent: 'codex', at: Date.now(), code: 'ECONNREFUSED' }] };
  await H.hook('codex', 'ev-2', 'SessionStart', drops);
  await H.hook('codex', 'ev-2', 'SessionStart', drops);
  const hooks = (await H.api('/api/state')).body.hub.hooks;
  assert.equal(hooks.dropped.count, 2); assert.deepEqual(hooks.dropped.byEvent, { PostToolUse: 1, Stop: 1 }); assert.equal(hooks.retriesAnswered, 3);
});

test('a launched MCP role that ends READY, or exits, without a verified probe is reported as denied, failed or not enrolled; nothing raw is shown', async (t) => {
  const sc = scratch(t); const tmp = sc.tmp;
  fs.mkdirSync(path.join(tmp, 'hub', 'mcp'), { recursive: true }); // the bridge credential `agenthub mcp install` writes
  fs.writeFileSync(path.join(tmp, 'hub', 'mcp', 'client.token'), `${crypto.randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  const { H, sh } = await hubWithShims(t, { sc });
  const dir = makeRepo(path.join(tmp, 'mcp-role'));
  execFileSync('git', ['checkout', '-q', '-b', 'feat/x'], { cwd: dir });
  fs.writeFileSync(path.join(H.fakeHome, '.claude.json'), JSON.stringify({ projects: { [fs.realpathSync(dir)]: { hasTrustDialogAccepted: true } } }));
  fs.writeFileSync(path.join(sh.ctl, 'hold-oneshot'), '');
  const created = await H.api('/api/runs', { flowId: 'review-only', artifacts: 'mcp', hold: false, launch: { reviewer: { provider: 'claude-cli', cwd: dir } } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const runId = created.body.id;
  let L; assert.ok(await waitFor(async () => { L = (await run(H, runId)).launch?.reviewer; return L?.sessionId && L.pid; }), 'launched');
  const uuid = L.sessionId.split(':')[1];
  // Its READY turn: the connect call was denied (the transcript holds the refusal, which names a token).
  const transcript = path.join(tmp, `${uuid}.jsonl`);
  const at = new Date().toISOString();
  await H.hook('claude', uuid, 'SessionStart', { source: 'startup', cwd: dir, transcript_path: transcript });
  await H.hook('claude', uuid, 'UserPromptSubmit', { prompt: 'READY prompt', cwd: dir, transcript_path: transcript });
  fs.writeFileSync(transcript, [
    { type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'mcp__agenthub__agenthub_session_connect', input: { token: 'agenthub-enroll:SECRET-TOKEN' } }] } },
    { type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: "Claude requested permissions to use mcp__agenthub__agenthub_session_connect (agenthub-enroll:SECRET-TOKEN), but you haven't granted it yet." }] } },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n');
  // A launched CLI role's Stop is held for its next instruction: not awaited here (its process exit releases it).
  const readyStop = H.hook('claude', uuid, 'Stop', { last_assistant_message: 'READY', cwd: dir, transcript_path: transcript });
  let st; let connect;
  assert.ok(await waitFor(async () => { st = (await H.api('/api/state')).body; connect = st.alerts.filter((a) => a.key?.startsWith(`connect:${runId}:reviewer:`)); return connect.length > 0; }), 'reported at READY');
  assert.deepEqual(connect.map((a) => a.key.split(':').at(-1)), ['permission-denied'], 'reported at READY, before any process exit');
  assert.match(connect[0].title, /not connected \(permission denied\)/);
  assert.doesNotMatch(JSON.stringify(connect) + JSON.stringify((await run(H, runId)).history), /SECRET-TOKEN|haven't granted/, 'no tool result or token');
  // Its process exits 0 with the denial in its output: the same reason, reported once.
  fs.writeFileSync(path.join(sh.ctl, `out-${uuid}`), [
    { type: 'system', subtype: 'permission_denied', tool_name: 'mcp__agenthub__agenthub_session_connect', tool_use_id: 'toolu_1' },
    { type: 'result', subtype: 'success', is_error: false, result: 'READY', permission_denials: [{ tool_name: 'mcp__agenthub__agenthub_session_connect', tool_use_id: 'toolu_1', tool_input: { token: 'agenthub-enroll:SECRET-TOKEN' } }] },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n');
  fs.writeFileSync(path.join(sh.ctl, `release-${uuid}`), '');
  assert.ok(await waitFor(async () => (await run(H, runId)).history.some((h) => h.event === 'process-exited')), 'exited');
  await readyStop;
  const r = await run(H, runId);
  st = (await H.api('/api/state')).body;
  connect = st.alerts.filter((a) => a.key?.startsWith(`connect:${runId}:reviewer:`));
  assert.equal(connect.length, 1); assert.equal(r.history.filter((h) => h.event === 'connect-unverified').length, 1);
  assert.match(r.history.find((h) => h.event === 'process-exited').note, /permission denied for mcp__agenthub__agenthub_session_connect/);
  assert.doesNotMatch(JSON.stringify(st.alerts) + JSON.stringify(r.history), /SECRET-TOKEN/);
  await H.api(`/api/runs/${runId}/stop`, {});

  // The same evidence from a Codex exec log; a connect that worked without a probe is unverified; no call is not enrolled.
  const log = (lines) => { const f = path.join(tmp, `exec-${Math.random().toString(16).slice(2)}.jsonl`); fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n')); return f; };
  const mcpCall = (status, extra = {}) => ({ type: 'item.completed', item: { id: 'item_1', type: 'mcp_tool_call', server: 'agenthub', tool: 'agenthub_session_connect', arguments: { token: 'agenthub-enroll:SECRET-TOKEN' }, status, ...extra } });
  const codex = { agent: 'codex', turns: 1 };
  let why = connectOutcome(codex, { logFile: log([{ type: 'item.started', item: { id: 'item_1', type: 'mcp_tool_call', tool: 'agenthub_session_connect', status: 'in_progress' } }, mcpCall('failed', { error: { message: 'MCP tool call cancelled: interactive approval is unavailable in exec mode' } })]) });
  assert.equal(why.kind, 'permission-denied'); assert.match(why.detail, /interactive approval/); assert.doesNotMatch(why.detail, /SECRET|cancelled:/);
  why = connectOutcome(codex, { logFile: log([mcpCall('failed', { error: { message: 'connection refused by agenthub-enroll:SECRET-TOKEN' } })]) });
  assert.equal(why.kind, 'tool-error'); assert.doesNotMatch(why.detail, /SECRET|refused by/);
  why = connectOutcome(codex, { logFile: log([mcpCall('completed', { result: { content: [{ type: 'text', text: '{"handle":"agenthub-session:SECRET"}' }] } })]) });
  assert.equal(why.kind, 'unverified'); assert.match(why.detail, /never agenthub_session_probe/); assert.doesNotMatch(why.detail, /SECRET/);
  assert.equal(connectOutcome(codex, { logFile: log([{ type: 'turn.completed' }]) }).kind, 'not-enrolled');
});

test('a late tool callback of an ended session does not claim the launch waiting for that session id; its real start does', async (t) => {
  const { H, sh, tmp } = await hubWithShims(t);
  const dir = makeRepo(path.join(tmp, 'late-claim'));
  execFileSync('git', ['checkout', '-q', '-b', 'feat/x'], { cwd: dir });
  fs.writeFileSync(path.join(H.fakeHome, '.claude.json'), JSON.stringify({ projects: { [fs.realpathSync(dir)]: { hasTrustDialogAccepted: true } } }));
  fs.writeFileSync(path.join(sh.ctl, 'hold-oneshot'), ''); // the launched CLI stays up until the run stops
  const created = await H.api('/api/runs', { flowId: 'review-only', launch: { reviewer: { provider: 'claude-cli', cwd: dir } } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  let L; assert.ok(await waitFor(async () => { L = (await run(H, created.body.id)).launch?.reviewer; return L?.sessionId && L.pid; }));
  const uuid = L.sessionId.split(':')[1];
  await H.hook('claude', uuid, 'SessionEnd', { reason: 'other', cwd: dir });
  await H.hook('claude', uuid, 'PostToolUse', { tool_name: 'Read', tool_use_id: 'old', cwd: dir });
  assert.equal((await run(H, created.body.id)).launch.reviewer.state, 'launching', 'a callback after SessionEnd proves nothing');
  await H.hook('claude', uuid, 'SessionStart', { source: 'startup', cwd: dir });
  assert.equal((await run(H, created.body.id)).launch.reviewer.state, 'registered');
  await H.api(`/api/runs/${created.body.id}/stop`, {});
});
