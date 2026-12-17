import { startCodeHub as startHub } from '../code-fixture.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { makeRepo, sleep } from '../helpers.mjs';

let H;
before(async () => { H = await startHub({ env: { AGENTHUB_HOLD_SECONDS: '2', AGENTHUB_STALE_MINUTES: '0.25' } }); });
after(async () => { await H.stop(); });

test('health, static UI, traversal, unknown route', async () => {
  assert.equal((await H.api('/healthz')).status, 200);
  const r = await fetch(`${H.base}/`); assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/html/);
  assert.equal((await fetch(`${H.base}/ui/../server/hub.mjs`)).status, 404);
  assert.equal((await fetch(`${H.base}/ui/%2e%2e/package.json`)).status, 404);
  assert.equal((await H.api('/api/nope')).status, 404);
});

test('malformed hook body does not crash the hub', async () => {
  const r = await fetch(`${H.base}/hook/claude`, { method: 'POST', body: '{not json' }); // no JSON content-type either
  assert.ok(r.status === 400 || r.status === 415, `refused as a client error (${r.status})`);
  const bad = await fetch(`${H.base}/hook/claude`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
  assert.equal(bad.status, 400);
  assert.equal((await H.api('/healthz')).status, 200);
  assert.equal((await H.hook('claude', '', 'Stop')).status, 400, 'no session id');
  assert.equal((await H.api('/hook/codex', { session_id: 'x' })).status, 400, 'no event name');
  assert.equal((await H.api('/healthz')).status, 200);
});

test('session lifecycle through hooks', async () => {
  const sid = 'life-1';
  await H.hook('claude', sid, 'SessionStart', { source: 'startup', session_title: 'Titled' });
  let s = (await H.api(`/api/sessions/claude:${sid}`)).body;
  assert.equal(s.status, 'idle'); assert.equal(s.name, 'Titled'); assert.equal(s.cwd, H.repo); assert.equal(s.model, 'test');
  await H.hook('claude', sid, 'UserPromptSubmit', { prompt: 'do it' });
  await H.hook('claude', sid, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls -la' }, tool_use_id: 't1' });
  await H.hook('claude', sid, 'PostToolUse', { tool_name: 'Write', tool_input: { file_path: '/x/y.js', content: 'zzz' } });
  s = (await H.api(`/api/sessions/claude:${sid}`)).body;
  assert.equal(s.status, 'working'); assert.equal(s.turns, 1); assert.equal(s.toolCalls, 2);
  assert.deepEqual(s.messages.map((m) => m.kind), ['event', 'user', 'tool', 'tool']);
  assert.equal(s.messages[2].text, 'Bash: ls -la'); assert.equal(s.messages[3].text, 'Write: /x/y.js');
  await H.hook('claude', sid, 'Notification', { notification_type: 'permission_prompt', message: 'needs ok' });
  s = (await H.api(`/api/sessions/claude:${sid}`)).body;
  assert.equal(s.attention.type, 'permission_prompt');
  const st = (await H.api('/api/state')).body;
  assert.ok(st.alerts.some((a) => a.sessionId === `claude:${sid}` && /permission/.test(a.title)));
  const stop = await H.hook('claude', sid, 'Stop', { last_assistant_message: 'done.' });
  assert.deepEqual(stop.body, {});
  s = (await H.api(`/api/sessions/claude:${sid}`)).body;
  assert.equal(s.status, 'idle'); assert.equal(s.attention, null); assert.equal(s.messages.at(-1).kind, 'assistant');
  await H.hook('claude', sid, 'Interrupt'); s = (await H.api(`/api/sessions/claude:${sid}`)).body; assert.equal(s.status, 'idle');
  await H.hook('claude', sid, 'Weird'); s = (await H.api(`/api/sessions/claude:${sid}`)).body; assert.equal(s.messages.at(-1).text, 'Weird');
  await H.hook('claude', sid, 'SessionEnd', { reason: 'other' });
  s = (await H.api(`/api/sessions/claude:${sid}`)).body; assert.equal(s.status, 'ended'); assert.equal(s.endReason, 'other');
  // a hook after "ended" revives the session
  await H.hook('claude', sid, 'UserPromptSubmit', { prompt: 'again' });
  s = (await H.api(`/api/sessions/claude:${sid}`)).body; assert.equal(s.status, 'working'); assert.equal(s.endedAt, null);
  await H.hook('claude', sid, 'SessionEnd', { reason: 'other' });
});

test('delivery: outbox at next prompt, outbox at stop, mailbox, codex queue fallback, release', async () => {
  const a = 'deliv-a';
  await H.hook('claude', a, 'SessionStart', { source: 'startup' });
  let r = await H.api(`/api/sessions/claude:${a}/send`, { text: 'hello idle' });
  assert.equal(r.body.transport, 'outbox-next-prompt');
  r = await H.hook('claude', a, 'UserPromptSubmit', { prompt: 'x' });
  assert.match(r.body.hookSpecificOutput.additionalContext, /hello idle/);
  r = await H.api(`/api/sessions/claude:${a}/send`, { text: 'while working' });
  assert.equal(r.body.transport, 'outbox-at-stop');
  r = await H.hook('claude', a, 'Stop', { last_assistant_message: 'ok' });
  assert.equal(r.body.decision, 'block'); assert.match(r.body.reason, /while working/);
  // mailbox: idle session with a poller
  await H.hook('claude', a, 'Stop', { last_assistant_message: 'ok', stop_hook_active: true });
  const poll = fetch(`${H.base}/mailbox/claude:${a}?wait=5000`).then(async (x) => ({ status: x.status, body: await x.text() }));
  await sleep(150);
  r = await H.api(`/api/sessions/claude:${a}/send`, { text: 'wake' });
  assert.equal(r.body.transport, 'mailbox');
  const got = await poll; assert.equal(got.status, 200); assert.match(got.body, /wake/);
  assert.equal((await H.api(`/api/sessions/claude:${a}`)).body.status, 'working');
  // mailbox timeout → 204; unknown session → 404
  const t = await fetch(`${H.base}/mailbox/claude:${a}?wait=300`); assert.equal(t.status, 204);
  assert.equal((await fetch(`${H.base}/mailbox/claude:nobody?wait=10`)).status, 404);
  // codex idle: queue attempted and fails for a fake id → outbox
  const c = 'deliv-c';
  await H.hook('codex', c, 'SessionStart', { source: 'startup' });
  r = await H.api(`/api/sessions/codex:${c}/send`, { text: 'to codex' });
  assert.equal(r.body.transport, 'outbox-next-prompt');
  assert.match(H.log(), /codex queue failed/);
  // empty text rejected; unknown session 404
  assert.equal((await H.api(`/api/sessions/codex:${c}/send`, { text: '  ' })).status, 400);
  assert.equal((await H.api(`/api/sessions/claude:nobody/send`, { text: 'x' })).status, 404);
  // release endpoint on a non-held session is harmless
  assert.equal((await H.api(`/api/sessions/claude:${a}/release`, {})).status, 200);
  for (const [ag, id] of [['claude', a], ['codex', c]]) await H.hook(ag, id, 'SessionEnd', { reason: 'other' });
});

test('flows: definitions, validation, user flows', async () => {
  const flows = (await H.api('/api/flows')).body;
  assert.ok(flows.length >= 5);
  for (const id of ['implement-review', 'plan-implement-review', 'ping-pong', 'relay', 'review-only']) assert.ok(flows.some((f) => f.id === id && f.builtin), id);
  let r = await H.api('/api/flows/bad-flow', { id: 'bad-flow', name: 'Bad', roles: { a: {} }, steps: [{ id: 's', role: 'zzz' }] }, 'PUT');
  assert.equal(r.status, 400); assert.match(r.body.error, /unknown role zzz/); assert.match(r.body.error, /no next\/route/);
  const good = { id: 'my-flow', name: 'Mine', roles: { a: { label: 'A' } }, params: {}, checks: {}, steps: [{ id: 'go', role: 'a', prompt: 'hi {{params.x}}', next: 'end' }, { id: 'end', role: 'a', terminal: true }] };
  r = await H.api('/api/flows/my-flow', good, 'PUT'); assert.equal(r.status, 200); assert.equal(r.body.builtin, false);
  assert.ok((await H.api('/api/flows')).body.some((f) => f.id === 'my-flow'));
  r = await H.api('/api/flows/implement-review', {}, 'DELETE');
  assert.equal(r.status, 409); assert.equal(r.body.code, 'builtin_flow'); assert.match(r.body.error, /built-in/);
  assert.equal((await H.api('/api/flows/implement-review')).status, 200, 'the built-in flow is still there');
  assert.equal((await H.api('/api/flows/my-flow', {}, 'DELETE')).status, 200);
  assert.equal((await H.api('/api/flows/my-flow')).status, 404);
  r = await H.api('/api/flows/my-flow', {}, 'DELETE');
  assert.equal(r.status, 404); assert.equal(r.body.code, 'unknown_flow');
});

test('run start validation', async () => {
  await H.hook('claude', 'v1', 'SessionStart', { source: 'startup' });
  await H.hook('codex', 'v2', 'SessionStart', { source: 'startup' });
  assert.equal((await H.api('/api/runs', { flowId: 'nope', bindings: {} })).status, 404);
  let r = await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:v1' } });
  assert.equal(r.status, 400); assert.match(r.body.error, /reviewer is not bound/);
  r = await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:v1', reviewer: 'codex:ghost' } });
  assert.equal(r.status, 400);
  r = await H.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: 'claude:v1', implementer: 'claude:v1', reviewer: 'codex:v2' }, params: {} });
  assert.equal(r.status, 400); assert.match(r.body.error, /task is required/);
  // maxRounds feeds maxVisits, where 0 would mean no limit: the param's min refuses it before anything is reserved.
  r = await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:v1', reviewer: 'codex:v2' }, params: { maxRounds: 0 } });
  assert.equal(r.status, 400); assert.match(r.body.error, /param maxRounds must be at least 1/);
  r = await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:v1', reviewer: 'codex:v2' }, params: { maxRounds: '2' } });
  assert.equal(r.status, 200); assert.equal(r.body.params.maxRounds, 2); assert.equal(r.body.params.postToGithub, false);
  const dup = await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:v1', b: 'codex:v2' } });
  assert.equal(dup.status, 409);
  await H.api(`/api/runs/${r.body.id}/stop`, {});
  // sessions in an ended run can be re-bound
  const again = await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:v1', b: 'codex:v2' } });
  assert.equal(again.status, 200);
  await H.api(`/api/runs/${again.body.id}/stop`, {});
  await H.hook('codex', 'v2', 'SessionEnd', { reason: 'other' });
  // An ended (inactive) session can be bound: the run records it and waits for that session to resume.
  const ended = await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:v1', b: 'codex:v2' } });
  assert.equal(ended.status, 200, JSON.stringify(ended.body));
  assert.ok(ended.body.history.some((h) => h.event === 'bound-inactive' && h.role === 'b' && h.sessionId === 'codex:v2'));
  assert.equal((await H.api('/api/sessions/codex:v2')).body.status, 'ended', 'binding does not pretend the session is live');
  // One active run per session holds for inactive sessions too.
  const twice = await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'codex:v2', b: 'claude:v1' } });
  assert.equal(twice.status, 409); assert.match(twice.body.error, /already in run/);
  await H.api(`/api/runs/${ended.body.id}/stop`, {});
  // Unknown, forgotten and helper sessions are still refused.
  await H.hook('codex', 'v3', 'SessionStart', { source: 'startup' });
  await H.hook('codex', 'v3', 'UserPromptSubmit', { prompt: 'This is an app-generated request: suggest a next message' });
  const helper = await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:v1', b: 'codex:v3' } });
  assert.equal(helper.status, 400); assert.match(helper.body.error, /helper thread/);
  await H.hook('codex', 'v4', 'SessionStart', { source: 'startup' });
  await H.hook('codex', 'v4', 'SessionEnd', { reason: 'other' });
  assert.equal((await H.api('/api/sessions/codex:v4', {}, 'DELETE')).status, 200);
  const forgotten = await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:v1', b: 'codex:v4' } });
  assert.equal(forgotten.status, 400); assert.match(forgotten.body.error, /unknown session/);
  for (const bad of ['', 42, 'claude:../x']) {
    const r2 = await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:v1', b: bad } });
    assert.equal(r2.status, 400, JSON.stringify(bad));
  }
  await H.hook('claude', 'v1', 'SessionEnd', { reason: 'other' });
});

test('an inactive session bound to a run gets its queued instruction when that same session resumes', async () => {
  const I = 'inact-i', R = 'inact-r';
  await H.hook('claude', I, 'SessionStart', { source: 'startup' });
  await H.hook('claude', I, 'SessionEnd', { reason: 'prompt_input_exit' });
  await H.hook('codex', R, 'SessionStart', { source: 'startup' });
  const res = await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'Resume-bound task', maxRounds: 2 }, hold: false });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const run = res.body;
  assert.equal(run.status, 'running'); assert.equal(run.step, 'implement');
  // Queued, not delivered: the session stays ended and nothing is resumed or forked for it.
  let impl = (await H.api(`/api/sessions/claude:${I}`)).body;
  assert.equal(impl.status, 'ended');
  assert.equal(impl.outbox.length, 1); assert.equal(impl.outbox[0].transport, 'outbox-next-prompt'); assert.match(impl.outbox[0].text, /Resume-bound task/);
  const queuedId = impl.outbox[0].id;
  assert.equal(impl.messages.find((m) => m.id === queuedId)?.deliveredAt ?? null, null);
  const alerts = (await H.api('/api/state')).body.alerts;
  assert.ok(alerts.some((a) => a.sessionId === `claude:${I}` && a.runId === run.id && /is inactive/.test(a.title) && /Resume this session with the same session ID/.test(a.detail)), JSON.stringify(alerts));
  assert.equal((await H.api('/api/state')).body.sessions.filter((x) => x.id.startsWith(`claude:${I}`)).length, 1, 'no new session was started for it');
  // A different session (a fork, or a new chat) does not answer for it.
  await H.hook('claude', `${I}-fork`, 'SessionStart', { source: 'startup' });
  await H.hook('claude', `${I}-fork`, 'UserPromptSubmit', { prompt: 'unrelated' });
  await H.hook('claude', `${I}-fork`, 'Stop', { last_assistant_message: 'fork answer' });
  assert.equal((await H.api(`/api/runs/${run.id}`)).body.step, 'implement');
  assert.equal((await H.api(`/api/sessions/claude:${I}`)).body.outbox.length, 1, 'still queued for the bound session');
  // The same session resumes: its SessionStart hook carries the run context and the queued instruction.
  const resumed = await H.hook('claude', I, 'SessionStart', { source: 'resume' });
  const ctx = resumed.body.hookSpecificOutput?.additionalContext || '';
  assert.match(ctx, new RegExp(`flow run ${run.id}`)); assert.match(ctx, /IMPLEMENTER/); assert.match(ctx, /Resume-bound task/);
  impl = (await H.api(`/api/sessions/claude:${I}`)).body;
  assert.equal(impl.status, 'idle'); assert.equal(impl.endedAt, null); assert.equal(impl.outbox.length, 0);
  assert.ok(impl.messages.find((m) => m.id === queuedId)?.deliveredAt, 'marked delivered');
  // Its next turn is the step's answer: the run moves on to the review.
  await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'go on' });
  await H.hook('claude', I, 'Stop', { last_assistant_message: 'Implemented after resume' });
  const st = await H.until((s) => s.runs.find((r) => r.id === run.id)?.step === 'review');
  assert.equal(st.runs.find((r) => r.id === run.id).step, 'review');
  const after = (await H.api(`/api/runs/${run.id}`)).body;
  assert.ok(after.history.some((h) => h.event === 'message' && h.sessionId === `claude:${I}` && /Implemented after resume/.test(h.message)));
  await H.api(`/api/runs/${run.id}/stop`, {});
  for (const [ag, id] of [['claude', I], ['codex', R], ['claude', `${I}-fork`]]) await H.hook(ag, id, 'SessionEnd', { reason: 'other' });
});

test('implement-review: exhausted path, hold timeout, stop releases hold, forget stops run', async () => {
  const I = 'ir-i', R = 'ir-r';
  await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
  const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { maxRounds: 1 }, hold: true })).body;
  assert.equal(run.step, 'implement'); assert.equal(run.history.at(-1).event, 'delivered'); // blank task still sends the Git handoff contract
  const instruction = await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'continue existing implementation' });
  assert.match(instruction.body.hookSpecificOutput.additionalContext, /Git work handoff/);
  // implementer ends a turn → held (hold max 2s in this hub) → times out → {}
  const t0 = Date.now();
  const stop1 = await H.hook('claude', I, 'Stop', { last_assistant_message: 'first increment' });
  assert.deepEqual(stop1.body, {}); assert.ok(Date.now() - t0 >= 1800, 'held until timeout');
  assert.match(H.log(), /hold on claude:ir-i expired/);
  let R1 = (await H.api(`/api/runs/${run.id}`)).body; assert.equal(R1.step, 'review');
  const rv = (await H.api(`/api/sessions/codex:${R}`)).body; assert.equal(rv.outbox.length, 1);
  await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r' });
  const revStop = H.hook('codex', R, 'Stop', { last_assistant_message: 'CHANGES REQUESTED\n1. nope' });
  await H.until((s) => s.sessions.find((x) => x.id === `codex:${R}`)?.status === 'waiting');
  // maxRounds 1 → the loop is exhausted right after the first review → implementer told; reviewer released
  R1 = (await H.api(`/api/runs/${run.id}`)).body;
  assert.equal(R1.status, 'done'); assert.equal(R1.outcome, 'failed'); assert.equal(R1.step, 'exhausted');
  assert.deepEqual((await revStop).body, {});
  const impl = (await H.api(`/api/sessions/claude:${I}`)).body;
  assert.match(impl.outbox.at(-1).text, /run stopped/i);
  assert.match(impl.outbox.at(-1).text, /Last stage: review/);
  // forget a session that is in a running run → run stopped
  const run2res = await H.api('/api/runs', { flowId: 'relay', bindings: { a: `claude:${I}`, b: `codex:${R}` } });
  const run2 = run2res.body;
  assert.equal(run2.status, 'running', `relay run after exhausted run: ${run2res.status} ${JSON.stringify(run2)}`);
  assert.equal((await H.api(`/api/sessions/claude:${I}`, {}, 'DELETE')).status, 200);
  assert.equal((await H.api(`/api/runs/${run2.id}`)).body.status, 'stopped');
  await H.hook('codex', R, 'SessionEnd', { reason: 'other' });
});

test('relay flow: bySpeaker routing, passive delivery, a turn that ended before its prompt arrived is not relayed', async () => {
  const A = 'rl-a', B = 'rl-b';
  await H.hook('claude', A, 'SessionStart', { source: 'startup' }); await H.hook('claude', B, 'SessionStart', { source: 'startup' });
  const run = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: `claude:${A}`, b: `claude:${B}` }, params: { maxMessages: 2 } })).body;
  const pend = (id, n = 1) => H.until((s) => s.sessions.find((x) => x.id === `claude:${id}`)?.pendingCount >= n);
  let r = await H.hook('claude', A, 'Stop', { last_assistant_message: 'from A' });
  assert.deepEqual(r.body, {}, 'relay never holds');
  await pend(B);
  const bOut = (await H.api(`/api/sessions/claude:${B}`)).body.outbox;
  assert.match(bOut[0].text, /from A/); assert.equal(bOut[0].transport, 'outbox-next-prompt', 'passive: queued for the next prompt, no wake');
  // B ends a turn it had started before A's message reached it: that turn is not an answer, so it is not relayed
  r = await H.hook('claude', B, 'Stop', { last_assistant_message: 'from B, about something else' });
  assert.equal(r.body.decision, 'block', 'B had A\'s message queued at its stop'); assert.match(r.body.reason, /from A/);
  await sleep(150);
  assert.equal((await H.api(`/api/sessions/claude:${A}`)).body.outbox.length, 0, 'the unrelated turn is not relayed');
  // B's next turn, the one that got A's message, is relayed to A
  r = await H.hook('claude', B, 'Stop', { last_assistant_message: 'from B', stop_hook_active: true });
  assert.deepEqual(r.body, {});
  await pend(A);
  assert.match((await H.api(`/api/sessions/claude:${A}`)).body.outbox[0].text, /from B/);
  const R2 = (await H.api(`/api/runs/${run.id}`)).body;
  assert.deepEqual(R2.history.filter((h) => h.event === 'routed').map((h) => h.route.by), ['speaker', 'speaker']);
  await H.api(`/api/runs/${run.id}/stop`, {});
  assert.equal((await H.api(`/api/sessions/claude:${A}`)).body.outbox.length, 0, 'stopping the run drops its queued step prompt');
  for (const id of [A, B]) await H.hook('claude', id, 'SessionEnd', { reason: 'other' });
});

test('ping-pong waits for a bound session to resume', async () => {
  const A = 'resume-a', B = 'resume-b';
  await H.hook('claude', A, 'SessionStart', { source: 'startup' });
  await H.hook('claude', B, 'SessionStart', { source: 'startup' });
  const run = (await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: `claude:${A}`, b: `claude:${B}` }, params: { task: 'Investigate missing messages' } })).body;
  await H.hook('claude', A, 'UserPromptSubmit', { prompt: 'Start' }); // receives kickoff
  await H.hook('claude', B, 'SessionEnd', { reason: 'other' });
  await H.hook('claude', A, 'Stop', { last_assistant_message: 'The old process exited; check the resumed session.' });
  const state = await H.until((s) => s.runs.some((r) => r.id === run.id && r.step === 'b-turn' && r.status === 'running')
    && s.sessions.find((x) => x.id === `claude:${B}`)?.pendingCount === 1
    && s.alerts.some((a) => a.runId === run.id && /is inactive/.test(a.title)));
  assert.equal(state.runs.find((r) => r.id === run.id).status, 'running');
  const pending = (await H.api(`/api/sessions/claude:${B}`)).body;
  assert.equal(pending.outbox.length, 1);
  assert.match(pending.outbox[0].text, /The old process exited/);
  assert.ok(state.alerts.some((a) => a.runId === run.id && /is inactive/.test(a.title)));
  const resumed = await H.hook('claude', B, 'SessionStart', { source: 'resume' });
  assert.match(resumed.body.hookSpecificOutput.additionalContext, /The old process exited/);
  assert.equal((await H.api(`/api/sessions/claude:${B}`)).body.outbox.length, 0);
  await H.hook('claude', B, 'Stop', { last_assistant_message: 'The resumed session received the queued turn.' });
  const routed = await H.until((s) => s.runs.some((r) => r.id === run.id && r.step === 'a-turn' && r.status === 'running'));
  assert.equal(routed.runs.find((r) => r.id === run.id).status, 'running');
  await H.api(`/api/runs/${run.id}/stop`, {});
  for (const id of [A, B]) await H.hook('claude', id, 'SessionEnd', { reason: 'other' });
});

test('review-only: single role, terminal outcomes', async () => {
  await H.hook('codex', 'ro', 'SessionStart', { source: 'startup' });
  const run = (await H.api('/api/runs', { flowId: 'review-only', bindings: { reviewer: 'codex:ro' }, params: { base: 'main' } })).body;
  assert.equal(run.status, 'running');
  await H.hook('codex', 'ro', 'UserPromptSubmit', { prompt: 'go' });
  const r = await H.hook('codex', 'ro', 'Stop', { last_assistant_message: 'CHANGES REQUESTED\n1. x' });
  assert.deepEqual(r.body, {});
  const R = (await H.api(`/api/runs/${run.id}`)).body;
  assert.equal(R.status, 'done'); assert.equal(R.outcome, 'changes-requested');
  await H.hook('codex', 'ro', 'SessionEnd', { reason: 'other' });
});

test('run controls: advance, swap, message, retry-checks, delete', async () => {
  const A = 'rc-a', B = 'rc-b';
  await H.hook('claude', A, 'SessionStart', { source: 'startup' }); await H.hook('codex', B, 'SessionStart', { source: 'startup' });
  const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${A}`, reviewer: `codex:${B}` }, params: { task: 'T', testCommand: 'exit 3' } })).body;
  assert.equal((await H.api(`/api/sessions/claude:${A}`)).body.outbox.length, 1, 'kickoff queued');
  let r = await H.api(`/api/runs/${run.id}/message`, { role: 'reviewer', text: 'heads up' });
  assert.equal(r.status, 200); assert.equal(r.body.transport, 'outbox-next-prompt');
  r = await H.api(`/api/runs/${run.id}/advance`, { stepId: 'review' });
  assert.equal(r.status, 200); assert.equal(r.body.step, 'review');
  assert.equal((await H.api(`/api/runs/${run.id}/advance`, { stepId: 'nope' })).status, 400);
  r = await H.api(`/api/runs/${run.id}/swap`, { a: 'implementer', b: 'reviewer' });
  assert.equal(r.body.bindings.implementer, `codex:${B}`); assert.equal(r.body.expecting.sessionId, `claude:${A}`, 'expecting follows the role');
  // retry reads the selected step's own turn: review has none yet, so its message check cannot run (nothing is recorded)
  r = await H.api(`/api/runs/${run.id}/retry-checks`, {});
  assert.equal(r.status, 409); assert.match(r.body.error, /message of step review is no longer recorded/);
  assert.equal((await H.api(`/api/runs/${run.id}/swap`, { a: 'x', b: 'y' })).status, 400);
  assert.equal((await H.api(`/api/runs/nope/stop`, {})).status, 404);
  assert.equal((await H.api(`/api/runs/${run.id}/delete`, {})).status, 200);
  assert.equal((await H.api(`/api/runs/${run.id}`)).status, 404);
  for (const [ag, id] of [['claude', A], ['codex', B]]) await H.hook(ag, id, 'SessionEnd', { reason: 'other' });
});

test('shell check failure routes and alerts; superseded messages dropped', async () => {
  const P = 'sc-p', I = 'sc-i', R = 'sc-r';
  for (const [ag, id] of [['claude', P], ['claude', I], ['codex', R]]) await H.hook(ag, id, 'SessionStart', { source: 'startup' });
  const flow = { id: 'check-flow', name: 'c', roles: { w: { label: 'w' } }, params: {}, checks: { boom: { type: 'shell', label: 'Boom', command: 'echo bad; exit 2', cwd: '{{roles.w.cwd}}' } },
    steps: [{ id: 'work', role: 'w', checks: ['boom'], route: { checks: { any_fail: 'again', all_pass: 'ok' } } }, { id: 'again', role: 'w', prompt: 'failed:\n{{checks}}', maxVisits: 1, onExhausted: 'bad', next: 'work' }, { id: 'ok', role: 'w', terminal: true }, { id: 'bad', role: 'w', terminal: true, outcome: 'failed' }] };
  assert.equal((await H.api('/api/flows/check-flow', flow, 'PUT')).status, 200);
  const run = (await H.api('/api/runs', { flowId: 'check-flow', bindings: { w: `claude:${I}` } })).body;
  const r = await H.hook('claude', I, 'Stop', { last_assistant_message: 'did work' });
  assert.equal(r.body.decision, 'block'); assert.match(r.body.reason, /Boom: FAIL/); assert.match(r.body.reason, /exit 2/);
  const st = (await H.api('/api/state')).body;
  assert.ok(st.alerts.some((a) => /Boom/.test(a.title)));
  const R1 = (await H.api(`/api/runs/${run.id}`)).body;
  assert.equal(R1.step, 'again'); assert.equal(R1.history.find((h) => h.event === 'routed').route.by, 'checks');
  await H.api(`/api/runs/${run.id}/stop`, {});
  // superseded: two run messages queued for the same idle session → only the latest stays
  const run2 = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: `claude:${P}`, b: `codex:${R}` } })).body;
  await H.hook('claude', P, 'Stop', { last_assistant_message: 'one' });
  await H.hook('claude', P, 'Stop', { last_assistant_message: 'two' });
  const rs = (await H.api(`/api/sessions/codex:${R}`)).body;
  assert.equal(rs.outbox.length, 1); assert.match(rs.outbox[0].text, /two/);
  assert.ok(rs.messages.some((m) => m.transport === 'superseded'));
  await H.api(`/api/runs/${run2.id}/stop`, {});
  for (const [ag, id] of [['claude', P], ['claude', I], ['codex', R]]) await H.hook(ag, id, 'SessionEnd', { reason: 'other' });
});

test('repos: add, worktree create/remove, spawn validation', async () => {
  const repo = fs.realpathSync(makeRepo(path.join(H.tmp, 'repo1')));
  let r = await H.api('/api/repos', { root: repo.replace('/private/var/', '/var/') }); // symlinked spelling on macOS
  const added = r.body;
  assert.equal(r.status, 200); assert.equal(r.body.name, 'repo1'); assert.equal(r.body.defaultBranch, 'main'); assert.equal(r.body.worktrees.length, 1);
  const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-nonrepo-'));
  try { assert.equal((await H.api('/api/repos', { root: nonRepo })).status, 400); } finally { fs.rmSync(nonRepo, { recursive: true }); }
  r = await H.api('/api/repos/worktrees', { root: repo, branch: 'feat/x', base: 'main' });
  assert.equal(r.status, 200); assert.ok(fs.existsSync(path.join(r.body.path, 'README.md')));
  const info = (await H.api('/api/repos')).body.find((x) => x.root === repo);
  assert.equal(info.worktrees.length, 2); assert.ok(info.worktrees.some((w) => w.branch === 'feat/x'));
  assert.equal((await H.api('/api/repos/worktrees', { root: repo, branch: 'feat/x' })).status, 500, 'path exists');
  assert.equal((await H.api('/api/repos/worktrees', { root: repo, branch: 'bad name!' })).status, 500);
  r = await H.api('/api/repos/worktrees', { root: repo, path: r.body.path }, 'DELETE'); assert.equal(r.status, 200);
  assert.equal((await H.api('/api/repos')).body.find((x) => x.root === repo).worktrees.length, 1);
  assert.equal((await H.api('/api/spawn', { agent: 'codex', cwd: '/nonexistent/dir', prompt: 'x' })).status, 400);
  assert.equal((await H.api('/api/spawn', { agent: 'codex', prompt: 'x' })).status, 400);
  for (const invalid of [{ model: 'bad model' }, { effort: 'persistent' }, { agent: 'unknown' }]) {
    const worktree = { root: repo, branch: 'rejected' };
    const res = await H.api('/api/spawn', { agent: 'codex', prompt: 'x', worktree, ...invalid });
    assert.equal(res.status, 400);
    assert.equal(fs.existsSync(path.join(repo, '.worktrees', worktree.branch)), false, 'a rejected launch must not create a checkout');
  }
  assert.ok(added.testCommand === null || typeof added.testCommand === 'string');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node --test' } }));
  assert.equal((await H.api('/api/repos/refresh', { root: repo })).status, 200);
  assert.equal((await H.api('/api/repos')).body.find((x) => x.root === repo).testCommand, 'npm test');
  assert.equal((await H.api(`/api/repos?root=${encodeURIComponent(repo.replace('/private/var/', '/var/'))}`, {}, 'DELETE')).status, 200);
  assert.ok(!(await H.api('/api/repos')).body.some((x) => x.root === repo));
});

test('transcripts: Claude jsonl and Codex rollout parsing', async () => {
  const cl = path.join(H.tmp, 'claude.jsonl');
  fs.writeFileSync(cl, [
    JSON.stringify({ type: 'user', timestamp: 't1', message: { role: 'user', content: [{ type: 'text', text: 'hi there' }] } }),
    JSON.stringify({ type: 'assistant', timestamp: 't2', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } }),
    JSON.stringify({ type: 'user', timestamp: 't3', message: { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'a b c' }] }] } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'side' }] } }),
    'garbage line',
  ].join('\n'));
  await H.hook('claude', 'tr-c', 'SessionStart', { source: 'startup', transcript_path: cl });
  let r = (await H.api('/api/sessions/claude:tr-c/transcript')).body;
  assert.deepEqual(r.entries.map((e) => `${e.role}:${e.kind}`), ['user:text', 'assistant:text', 'assistant:tool_use', 'tool:tool_result']);
  const cx = path.join(H.tmp, 'rollout.jsonl');
  fs.writeFileSync(cx, [
    // A rollout's first line names its own thread: the session whose hooks report it (another thread's file is never adopted).
    JSON.stringify({ timestamp: 'x', type: 'session_meta', payload: { id: 'tr-x', cwd: '/p', source: 'cli' } }),
    JSON.stringify({ timestamp: 'x', type: 'event_msg', payload: { type: 'user_message', message: 'fix it' } }),
    JSON.stringify({ timestamp: 'x', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":"ls"}' } }),
    JSON.stringify({ timestamp: 'x', type: 'response_item', payload: { type: 'function_call_output', output: 'files' } }),
    JSON.stringify({ timestamp: 'x', type: 'event_msg', payload: { type: 'agent_message', message: 'done' } }),
    JSON.stringify({ timestamp: 'x', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } }),
  ].join('\n'));
  await H.hook('codex', 'tr-x', 'SessionStart', { source: 'startup', transcript_path: cx });
  r = (await H.api('/api/sessions/codex:tr-x/transcript')).body;
  assert.deepEqual(r.entries.map((e) => `${e.role}:${e.kind}`), ['system:meta', 'user:text', 'assistant:tool_use', 'tool:tool_result', 'assistant:text']);
  assert.match((await H.api('/api/sessions/claude:tr-c/transcript?limit=1')).body.entries[0].text, /a b c/);
  await H.hook('claude', 'tr-c', 'SessionStart', { source: 'resume', transcript_path: '/definitely/missing.jsonl' });
  assert.match((await H.api('/api/sessions/claude:tr-c/transcript')).body.error, /not found/);
  for (const [ag, id] of [['claude', 'tr-c'], ['codex', 'tr-x']]) await H.hook(ag, id, 'SessionEnd', { reason: 'other' });
});

test('Claude live registry: discovery, naming, process gone; codex stale rule', async () => {
  const dir = path.join(H.fakeHome, '.claude', 'sessions');
  const registryFile = path.join(dir, `${process.pid}.json`);
  const registryEntry = { pid: process.pid, sessionId: 'reg-1', cwd: H.tmp, status: 'busy', name: 'From registry', kind: 'interactive', entrypoint: 'cli', messagingSocketPath: '/tmp/x.sock' };
  fs.writeFileSync(registryFile, JSON.stringify(registryEntry));
  let st = await H.until((s) => s.sessions.some((x) => x.id === 'claude:reg-1'), 8000);
  const s = st.sessions.find((x) => x.id === 'claude:reg-1');
  assert.equal(s.name, 'From registry'); assert.equal(s.status, 'working'); assert.equal(s.statusSource, 'registry'); assert.equal(s.pid, process.pid);
  // hooks become authoritative: idle via Stop stays idle even though the registry says busy
  await H.hook('claude', 'reg-1', 'Stop', { last_assistant_message: 'x' });
  await sleep(5500);
  assert.equal((await H.api('/api/sessions/claude:reg-1')).body.status, 'idle');
  fs.unlinkSync(registryFile);
  st = await H.until((x) => x.sessions.find((y) => y.id === 'claude:reg-1')?.status === 'ended', 8000);
  assert.equal(st.sessions.find((y) => y.id === 'claude:reg-1').endReason, 'process gone');
  fs.writeFileSync(registryFile, JSON.stringify(registryEntry));
  st = await H.until((x) => x.sessions.find((y) => y.id === 'claude:reg-1')?.status === 'idle', 8000);
  assert.equal(st.sessions.find((y) => y.id === 'claude:reg-1').endReason, null, 'resumed process is no longer marked gone');
  fs.unlinkSync(registryFile);
  // codex stale after 15s (AGENTHUB_STALE_MINUTES=0.25); a session inside a running run is never stale
  await H.hook('codex', 'stale-1', 'SessionStart', { source: 'startup' });
  await H.hook('codex', 'stale-2', 'SessionStart', { source: 'startup' });
  const keep = (await H.api('/api/runs', { flowId: 'review-only', bindings: { reviewer: 'codex:stale-2' } })).body;
  st = await H.until((x) => x.sessions.find((y) => y.id === 'codex:stale-1')?.status === 'ended', 25000);
  assert.equal(st.sessions.find((y) => y.id === 'codex:stale-2').status, 'idle', 'bound session not staled');
  await H.api(`/api/runs/${keep.id}/stop`, {});
  assert.match(st.sessions.find((y) => y.id === 'codex:stale-1').endReason, /stale/);
});

test('Claude desktop folder changes after Stop refresh the session and unblock workspace retry', async (t) => {
  const sid = 'desktop-relocated';
  const registryFile = path.join(H.fakeHome, '.claude', 'sessions', `${process.pid}.json`);
  const scratch = path.join(H.tmp, 'desktop-scratch'); fs.mkdirSync(scratch);
  const canonicalRepo = fs.realpathSync(makeRepo(path.join(H.tmp, 'desktop-project')));
  const repo = path.join(H.tmp, 'desktop-project-link');
  fs.symlinkSync(canonicalRepo, repo, 'dir');
  t.after(() => fs.rmSync(registryFile, { force: true }));
  const created = await H.api('/api/runs', { flowId: 'review-only', params: { base: 'HEAD' }, launch: { reviewer: { provider: 'claude-desktop', cwd: repo } } });
  assert.equal(created.status, 200);
  const runId = created.body.id;
  t.after(() => H.api(`/api/runs/${runId}/stop`, {}));
  const prompt = new URL(created.body.launch.reviewer.url).searchParams.get('q');
  await H.hook('claude', sid, 'UserPromptSubmit', { cwd: scratch, prompt });
  await H.hook('claude', sid, 'Stop', { cwd: scratch, last_assistant_message: 'READY' });
  assert.equal((await H.api(`/api/runs/${runId}`)).body.gate.kind, 'workspace');
  const before = (await H.api(`/api/sessions/claude:${sid}`)).body;
  // An older record pointing at the desired folder must not bypass a newer scratch-folder hook.
  const record = { pid: process.pid, sessionId: sid, cwd: repo, status: 'idle', entrypoint: 'claude-desktop', name: 'Old folder record', updatedAt: before.lastEventAt - 1000 };
  fs.writeFileSync(registryFile, JSON.stringify(record));
  let state = await H.until(s => s.sessions.find(x => x.id === `claude:${sid}`)?.name === record.name);
  assert.equal(state.sessions.find(x => x.id === `claude:${sid}`).name, record.name, 'registry pass occurred');
  assert.equal(state.sessions.find(x => x.id === `claude:${sid}`).cwd, scratch);
  assert.equal((await H.api(`/api/runs/${runId}/gate`, { action: 'continue' })).status, 409);
  // The app changes its real directory after Stop. No more prompt/tool/Stop hooks occur.
  record.updatedAt = Date.now();
  fs.writeFileSync(registryFile, JSON.stringify(record));
  // Retry immediately: it must reread the registry rather than depend on the five-second poll.
  const resumed = await H.api(`/api/runs/${runId}/gate`, { action: 'continue' });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.status, 'running');
  assert.equal(resumed.body.bindings.reviewer, `claude:${sid}`, 'the same desktop session remains bound');
  state = await H.until(s => s.sessions.find(x => x.id === `claude:${sid}`)?.repoRoot === canonicalRepo);
  const moved = state.sessions.find(x => x.id === `claude:${sid}`);
  assert.equal(moved.cwd, repo); assert.equal(moved.repoRoot, canonicalRepo); assert.equal(moved.branch, created.body.gitPlan.branch);
  assert.equal(moved.launchWorkspace.matches, true);
  assert.equal(moved.lastEventAt, before.lastEventAt, 'registry move does not fabricate a hook');
  assert.equal(moved.status, 'idle');
});

test('alerts: ack, ack-all, clear; names; llm disabled degrades', async () => {
  let st = (await H.api('/api/state')).body;
  assert.equal(st.hub.llm.enabled, false);
  assert.equal((await H.api('/api/digest/refresh', {})).status, 409);
  await H.hook('claude', 'al-1', 'SessionStart', { source: 'startup' });
  assert.equal((await H.api('/api/sessions/claude:al-1/summarize', {})).status, 409);
  assert.equal((await H.api('/api/sessions/claude:al-1/name', { name: 'Renamed' })).status, 200);
  assert.equal((await H.api('/api/sessions/claude:al-1')).body.name, 'Renamed');
  st = (await H.api('/api/state')).body;
  const a = st.alerts.find((x) => !x.acked);
  if (a) { assert.equal((await H.api(`/api/alerts/${a.id}/ack`, {})).status, 200); }
  assert.equal((await H.api('/api/alerts/ack-all', {})).status, 200);
  st = (await H.api('/api/state')).body; assert.ok(st.alerts.every((x) => x.acked));
  assert.equal((await H.api('/api/alerts', {}, 'DELETE')).status, 200);
  assert.equal((await H.api('/api/state')).body.alerts.length, 0);
  await H.hook('claude', 'al-1', 'SessionEnd', { reason: 'other' });
});

test('SSE stream delivers session and message events', async () => {
  const ctrl = new AbortController();
  const res = await fetch(`${H.base}/events`, { signal: ctrl.signal });
  const reader = res.body.getReader(); const dec = new TextDecoder();
  let buf = '';
  const readUntil = async (re, ms = 4000) => { const t0 = Date.now(); while (!re.test(buf) && Date.now() - t0 < ms) { const { value, done } = await Promise.race([reader.read(), sleep(300).then(() => ({ value: null, done: false }))]); if (done) break; if (value) buf += dec.decode(value); } return re.test(buf); };
  await H.hook('claude', 'sse-1', 'SessionStart', { source: 'startup' });
  assert.ok(await readUntil(/event: session[\s\S]*sse-1/), 'session event');
  await H.hook('claude', 'sse-1', 'UserPromptSubmit', { prompt: 'ping-sse' });
  assert.ok(await readUntil(/event: message[\s\S]*ping-sse/), 'message event');
  ctrl.abort();
  await H.hook('claude', 'sse-1', 'SessionEnd', { reason: 'other' });
});

test('unhold default: implementer goes idle→waiting (derived), partner reached by outbox + alert', async () => {
  const A = 'uh-a', B = 'uh-b';
  await H.hook('claude', A, 'SessionStart', { source: 'startup' }); await H.hook('codex', B, 'SessionStart', { source: 'startup' });
  const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${A}`, reviewer: `codex:${B}` }, params: { task: 'T', maxRounds: 2 } })).body;
  assert.equal(run.hold, false, 'flows no longer hold by default');
  await H.hook('claude', A, 'UserPromptSubmit', { prompt: 'go' });
  const t0 = Date.now();
  const r = await H.hook('claude', A, 'Stop', { last_assistant_message: 'done with the increment' });
  assert.deepEqual(r.body, {}); assert.ok(Date.now() - t0 < 1500, 'not held');
  let st = await H.until((s) => s.sessions.find((x) => x.id === `codex:${B}`)?.pendingCount === 1); // routed and delivered after the hook was answered
  const a = st.sessions.find((x) => x.id === `claude:${A}`);
  assert.equal(a.status, 'waiting'); assert.equal(a.waitingFor, `codex:${B}`); assert.equal(a.held, false);
  const b = st.sessions.find((x) => x.id === `codex:${B}`);
  assert.equal(b.status, 'idle'); assert.equal(b.pendingCount, 1);
  assert.ok(st.alerts.some((al) => al.sessionId === `codex:${B}` && /cannot be reached/.test(al.title)), 'unreachable alert for the reviewer');
  const detail = (await H.api(`/api/sessions/claude:${A}`)).body;
  assert.equal(detail.status, 'waiting', 'detail view agrees');
  // explicit hold still available per run
  await H.api(`/api/runs/${run.id}/stop`, {});
  const held = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${A}`, reviewer: `codex:${B}` }, params: { maxRounds: 2 }, hold: true })).body;
  assert.equal(held.hold, true);
  await H.api(`/api/runs/${held.id}/stop`, {});
  for (const [ag, id] of [['claude', A], ['codex', B]]) await H.hook(ag, id, 'SessionEnd', { reason: 'other' });
});

test('mute: no relay out, deliveries wait, unmute flushes through a waiting mailbox', async () => {
  const M = 'mu-m', P = 'mu-p';
  await H.hook('claude', M, 'SessionStart', { source: 'startup' }); await H.hook('claude', P, 'SessionStart', { source: 'startup' });
  let r = await H.api(`/api/sessions/claude:${M}/mute`, { muted: true });
  assert.equal(r.status, 200); assert.equal(r.body.muted, true);
  assert.equal((await H.api('/api/state')).body.sessions.find((x) => x.id === `claude:${M}`).muted, true);
  r = await H.api(`/api/sessions/claude:${M}/send`, { text: 'while muted' });
  assert.equal(r.body.transport, 'muted');
  assert.equal((await H.api(`/api/sessions/claude:${M}`)).body.outbox.length, 1);
  const run = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: `claude:${M}`, b: `claude:${P}` } })).body;
  await H.hook('claude', M, 'Stop', { last_assistant_message: 'this must not be relayed' });
  assert.equal((await H.api(`/api/sessions/claude:${P}`)).body.outbox.length, 0, 'muted turn not relayed');
  assert.match(H.log(), /is muted; its turn is not relayed/);
  // unmute while a mailbox poller waits → flushed through it
  const poll = fetch(`${H.base}/mailbox/claude:${M}?wait=5000`).then(async (x) => ({ status: x.status, body: await x.text() }));
  await sleep(150);
  r = await H.api(`/api/sessions/claude:${M}/mute`, { muted: false });
  assert.equal(r.body.muted, false); assert.equal(r.body.flushed, 'mailbox');
  const got = await poll; assert.equal(got.status, 200); assert.match(got.body, /while muted/);
  await H.api(`/api/runs/${run.id}/stop`, {});
  for (const id of [M, P]) await H.hook('claude', id, 'SessionEnd', { reason: 'other' });
});

test('duplicate hook events within 3s are ignored (hooks installed twice)', async () => {
  const D = 'dup-1';
  await H.hook('claude', D, 'SessionStart', { source: 'startup' });
  await H.hook('claude', D, 'UserPromptSubmit', { prompt: 'p' });
  await H.hook('claude', D, 'Stop', { last_assistant_message: 'same answer', turn_id: 't1' });
  await H.hook('claude', D, 'Stop', { last_assistant_message: 'same answer', turn_id: 't1' });
  await H.hook('claude', D, 'Stop', { last_assistant_message: 'different answer', turn_id: 't2' });
  const s = (await H.api(`/api/sessions/claude:${D}`)).body;
  assert.equal(s.messages.filter((m) => m.kind === 'assistant').length, 2);
  assert.match(H.log(), /duplicate Stop ignored \(1 Stop; 1 total across events;/);
  await H.hook('claude', D, 'UserPromptSubmit', { prompt: 'another' });
  await H.hook('claude', D, 'UserPromptSubmit', { prompt: 'another' });
  const counts = (await H.api(`/api/sessions/claude:${D}`)).body;
  assert.equal(counts.duplicates, 2);
  assert.deepEqual(counts.duplicatesByEvent, { stop: 1, userpromptsubmit: 1 });
  await H.hook('claude', D, 'SessionEnd', { reason: 'other' });
});
