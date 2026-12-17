// A comparison of four sessions on a running hub (two Claude, two Codex; idle, ended, bound to a run, still working):
// creating, reading and confirming it changes nothing a session or run can observe, and the comparison survives a
// rename and a restart with the same four sessions selected. Deleting it leaves sessions, messages and the run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { startHub } from '../helpers.mjs';

const TASK = 'Add a dark mode toggle to the settings page';
const IDS = ['claude:cmp-a', 'claude:cmp-b', 'codex:cmp-c', 'codex:cmp-d'];
const FLOW = { id: 'cmp-observed', name: 'Observed role fixture', hold: false, roles: { worker: {} }, params: {}, checks: {}, steps: [
  { id: 'work', role: 'worker', prompt: 'Queued for later; never sent by a comparison', passive: true, next: 'finish' },
  { id: 'finish', role: 'worker', prompt: 'Report', passive: true, terminal: true },
] };

/** Everything a comparison must leave alone, as the hub reports it and as its database holds it. */
async function effects(h) {
  const state = (await h.api('/api/state')).body;
  const sessions = IDS.map((id) => {
    const s = state.sessions.find((x) => x.id === id);
    return s && { id, status: s.status, name: s.name, turns: s.turns, toolCalls: s.toolCalls, pendingCount: s.pendingCount, held: s.held, mailbox: s.mailbox,
      attention: s.attention, lastEventAt: s.lastEventAt, messageCount: s.messageCount, runId: s.runId, summary: s.summary, topic: s.topic, run: s.run };
  });
  const outboxes = {};
  for (const id of IDS) outboxes[id] = (await h.api(`/api/sessions/${encodeURIComponent(id)}`)).body.outbox;
  const runs = (await h.api('/api/runs')).body.map((r) => ({ id: r.id, status: r.status, step: r.step }));
  const db = new DatabaseSync(path.join(h.tmp, 'hub', 'state.db'), { readOnly: true });
  try {
    const one = (sql) => JSON.stringify(db.prepare(sql).all());
    return {
      sessions, outboxes, runs,
      messages: one('SELECT count(*) AS n, max(id) AS last FROM messages'),
      bindings: one('SELECT * FROM run_sessions ORDER BY rowid'),
      enrollments: one('SELECT id, used_at, revoked_at FROM enrollments ORDER BY rowid'),
      handles: one('SELECT id, last_used_at, revoked_at FROM role_handles ORDER BY rowid'),
      agents: one('SELECT id, state FROM agents ORDER BY rowid'),
      deliveries: one('SELECT id, injected_at, consumed_at, dropped_at FROM agent_deliveries ORDER BY rowid'),
      attempts: one('SELECT id, state FROM agent_attempts ORDER BY rowid'),
      summaries: one('SELECT * FROM message_summaries ORDER BY rowid'),
      executions: one('SELECT id, state, ended_at FROM step_executions ORDER BY rowid'),
      modelCalls: one("SELECT count(*) AS n FROM usage_events WHERE session_id = 'hub'"),
      board: one('SELECT count(*) AS n FROM board_posts'),
      delivered: h.log().split('\n').filter((l) => /→ /.test(l)).length,
    };
  } finally { db.close(); }
}

test('four existing sessions are compared, confirmed, renamed and restarted with zero effect on any of them', async (t) => {
  let h = await startHub();
  const home = h.tmp;
  fs.writeFileSync(path.join(home, 'inventory.json'), JSON.stringify({
    task: 'session-comparisons-hub', root: home, paths: ['hub/', 'HOME/', 'test-bin/', 'inventory.json'], sessions: [...IDS, 'codex:cmp-other'],
    flows: [FLOW.id], runs: 'one run of cmp-observed', worktrees: [], processes: ['the disposable hub this test starts twice (stopped in t.after)'],
    liveHubUsed: false, cleanup: 'Stop the hub and remove this exact root.',
  }));
  t.after(async () => { await h.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  for (const id of IDS) {
    const [agent, sid] = id.split(':');
    await h.hook(agent, sid, 'SessionStart');
    await h.hook(agent, sid, 'UserPromptSubmit', { prompt: TASK });
    await h.hook(agent, sid, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: 'settings.tsx' }, tool_response: 'ok' });
    if (sid !== 'cmp-d') await h.hook(agent, sid, 'Stop', { last_assistant_message: `Toggle added (${sid}).` }); // cmp-d is still working
  }
  await h.hook('claude', 'cmp-b', 'SessionEnd', { reason: 'other' });
  // codex:cmp-c is already in a run, with a queued (passive) prompt waiting in its outbox.
  assert.equal((await h.api(`/api/flows/${FLOW.id}`, FLOW, 'PUT')).status, 200);
  const run = (await h.api('/api/runs', { flowId: FLOW.id, bindings: { worker: 'codex:cmp-c' } })).body;
  assert.ok(run.id, JSON.stringify(run));
  await h.until((s) => s.sessions.find((x) => x.id === 'codex:cmp-c')?.runId === run.id);

  const before = await effects(h);
  assert.equal(before.sessions.find((s) => s.id === 'claude:cmp-b').status, 'ended');
  assert.equal(before.sessions.find((s) => s.id === 'codex:cmp-d').status, 'working');

  const created = await h.api('/api/session-comparisons', { sessionIds: IDS });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  assert.deepEqual(created.body.members.map((m) => m.sessionId), IDS);
  assert.equal(created.body.commonPrompt.sessions, 4);
  let rep = (await h.api(`/api/session-comparisons/${id}`, { rev: 1, members: created.body.members.map((m) => ({ sessionId: m.sessionId, startMessageId: m.start.messageId })) }, 'PUT')).body;
  assert.equal(rep.rev, 2, JSON.stringify(rep));
  const handoffs = rep.members.filter((m) => m.handoff).map((m) => ({ sessionId: m.sessionId, handoffMessageId: m.handoff.messageId }));
  assert.equal(handoffs.length, 3, 'the working session has no reply yet');
  rep = (await h.api(`/api/session-comparisons/${id}`, { rev: 2, members: handoffs }, 'PUT')).body;
  for (let i = 0; i < 3; i++) rep = (await h.api(`/api/session-comparisons/${id}`)).body;
  assert.equal((await h.api('/api/session-comparisons')).body.items.length, 1);
  const by = (r, sid) => r.members.find((m) => m.sessionId === sid);
  assert.match(by(rep, 'claude:cmp-a').handoff.text, /Toggle added \(cmp-a\)/);
  assert.equal(by(rep, 'claude:cmp-a').activity.toolCalls, 1);
  assert.equal(by(rep, 'codex:cmp-d').window.state, 'in-progress');
  assert.equal(by(rep, 'codex:cmp-c').session.run.id, run.id);
  assert.equal(by(rep, 'claude:cmp-a').usage.coverage, 'unavailable', 'no transcript: said, not shown as zero');

  assert.deepEqual(await effects(h), before, 'no prompt, delivery, binding, enrollment, acknowledgement, model call or session change');

  // Rename one session, restart the hub: the same four, in the same order, with their markers.
  assert.equal((await h.api('/api/sessions/claude:cmp-a/name', { name: 'Renamed attempt' })).status, 200);
  await h.stop();
  h = await startHub({ home });
  const after = (await h.api(`/api/session-comparisons/${id}`)).body;
  assert.deepEqual(after.members.map((m) => m.sessionId), IDS);
  assert.equal(after.rev, 3);
  assert.equal(by(after, 'claude:cmp-a').session.title, 'Renamed attempt');
  assert.equal(by(after, 'claude:cmp-a').session.renamed, true);
  assert.deepEqual(after.members.map((m) => [m.start?.state, m.handoff?.state ?? null]), [['confirmed', 'confirmed'], ['confirmed', 'confirmed'], ['confirmed', 'confirmed'], ['confirmed', null]]);

  // Deleting the comparison leaves the sessions, their messages and the run.
  const kept = await effects(h);
  assert.equal((await h.api(`/api/session-comparisons/${id}`, undefined, 'DELETE')).status, 200);
  assert.equal((await h.api(`/api/session-comparisons/${id}`)).status, 404);
  const left = await effects(h);
  assert.deepEqual(left.sessions, kept.sessions); assert.equal(left.messages, kept.messages); assert.deepEqual(left.runs, kept.runs); assert.equal(left.bindings, kept.bindings);
  assert.equal((await h.api(`/api/runs/${run.id}`)).status, 200);
});

const STEP_FLOW = { id: 'cmp-delivered', name: 'Delivered step fixture', hold: false, roles: { worker: {} }, params: {}, checks: {}, steps: [
  { id: 'work', role: 'worker', prompt: 'Assigned step: shorten the toggle label', passive: true, next: 'finish' },
  { id: 'finish', role: 'worker', prompt: 'Report', passive: true, terminal: true },
] };

test('a delivered flow step can start a comparison at its delivery time; a step still queued cannot', async (t) => {
  const h = await startHub();
  fs.writeFileSync(path.join(h.tmp, 'inventory.json'), JSON.stringify({
    task: 'session-comparisons-hub delivered step', root: h.tmp, paths: ['hub/', 'HOME/', 'test-bin/', 'inventory.json'], sessions: ['claude:cmp-p', 'codex:cmp-q'],
    flows: [STEP_FLOW.id], runs: 'one run of cmp-delivered per session', worktrees: [], processes: ['the disposable hub this test starts (stopped in t.after)'],
    liveHubUsed: false, cleanup: 'Stop the hub and remove this exact root.',
  }));
  t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true }); });
  const poll = async (fn, what) => { for (let i = 0; i < 160; i++) { const v = await fn(); if (v) return v; await sleep(50); } assert.fail(`timed out waiting for ${what}`); };
  // The archived step message (kind partner), once the archive has it.
  const stepMessage = async (sid) => (await h.api(`/api/sessions/${sid}/messages`)).body.items?.find((m) => m.kind === 'partner' && /shorten the toggle label/.test(m.text));
  const member = (r, sid) => r.members.find((m) => m.sessionId === sid);

  for (const [agent, sid] of [['claude', 'cmp-p'], ['codex', 'cmp-q']]) {
    await h.hook(agent, sid, 'SessionStart');
    await h.hook(agent, sid, 'UserPromptSubmit', { prompt: TASK });
  }
  await h.hook('codex', 'cmp-q', 'Stop', { last_assistant_message: 'Earlier reply (cmp-q).' }); // idle: its step waits for a next prompt that never comes
  assert.equal((await h.api(`/api/flows/${STEP_FLOW.id}`, STEP_FLOW, 'PUT')).status, 200);
  for (const sid of ['claude:cmp-p', 'codex:cmp-q']) {
    const run = await h.api('/api/runs', { flowId: STEP_FLOW.id, hold: false, bindings: { worker: sid } });
    assert.ok(run.body.id, JSON.stringify(run.body));
  }
  const queuedState = await h.until((s) => ['claude:cmp-p', 'codex:cmp-q'].every((id) => s.sessions.find((x) => x.id === id)?.pendingCount > 0));
  assert.ok(['claude:cmp-p', 'codex:cmp-q'].every((id) => queuedState.sessions.find((x) => x.id === id)?.pendingCount > 0), 'both steps are queued');

  // cmp-p is mid-turn: the Stop that ends that turn records its reply, then hands the step over as blocking feedback.
  const handed = await h.hook('claude', 'cmp-p', 'Stop', { last_assistant_message: 'Earlier reply (cmp-p).' });
  assert.equal(handed.body.decision, 'block'); assert.match(handed.body.reason, /shorten the toggle label/);
  const delivered = await poll(async () => { const m = await stepMessage('claude:cmp-p'); return m?.deliveredAt && m; }, 'the delivered step in the archive');
  const queued = await poll(() => stepMessage('codex:cmp-q'), 'the queued step in the archive');
  assert.equal(queued.deliveredAt, undefined, 'still queued');
  const queuedOutbox = (await h.api('/api/sessions/codex:cmp-q')).body.outbox;

  const c = (await h.api('/api/session-comparisons', { sessionIds: ['claude:cmp-p', 'codex:cmp-q'] })).body;
  assert.ok(member(c, 'claude:cmp-p').prompts.some((p) => p.id === delivered.id && p.ts === delivered.deliveredAt && p.flow), 'offered as a start, at its delivery time');
  assert.ok(!member(c, 'codex:cmp-q').prompts.some((p) => p.id === queued.id), 'a queued step is not offered');
  const refused = await h.api(`/api/session-comparisons/${c.id}`, { rev: 1, members: [{ sessionId: 'codex:cmp-q', startMessageId: queued.id }] }, 'PUT');
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  let rep = (await h.api(`/api/session-comparisons/${c.id}`, { rev: 1, members: [{ sessionId: 'claude:cmp-p', startMessageId: delivered.id }] }, 'PUT')).body;
  assert.equal(rep.rev, 2, JSON.stringify(rep));
  const p = member(rep, 'claude:cmp-p');
  assert.deepEqual([p.start.state, p.start.ts, p.window.start], ['confirmed', delivered.deliveredAt, delivered.deliveredAt]);
  assert.equal(p.handoff, null, 'the reply that ended the previous turn is not the step\'s handoff');
  assert.equal(p.replies.length, 0);

  // The reply that follows the handed-over step is.
  await h.hook('claude', 'cmp-p', 'Stop', { last_assistant_message: 'Label shortened (cmp-p).', stop_hook_active: true });
  rep = await poll(async () => { const r = (await h.api(`/api/session-comparisons/${c.id}`)).body; return member(r, 'claude:cmp-p')?.handoff && r; }, 'the reply to the step');
  assert.equal(member(rep, 'claude:cmp-p').handoff.state, 'suggested');
  assert.match(member(rep, 'claude:cmp-p').handoff.text, /Label shortened \(cmp-p\)/);

  // Comparing delivered nothing: the queued step is still queued, exactly as it was.
  assert.deepEqual((await h.api('/api/sessions/codex:cmp-q')).body.outbox, queuedOutbox);
  assert.equal((await stepMessage('codex:cmp-q')).deliveredAt, undefined);
});

test('comparison routes refuse a bad selection without touching the hub', async (t) => {
  const h = await startHub();
  t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true }); });
  await h.hook('claude', 'solo', 'SessionStart');
  assert.equal((await h.api('/api/session-comparisons', { sessionIds: ['claude:solo'] })).status, 400);
  assert.equal((await h.api('/api/session-comparisons', { sessionIds: ['claude:solo', 'codex:unknown'] })).status, 400);
  assert.equal((await h.api('/api/session-comparisons/missing')).status, 404);
  assert.equal((await h.api('/api/session-comparisons/missing', { rev: 1 }, 'PUT')).status, 404);
  assert.deepEqual((await h.api('/api/session-comparisons')).body, { items: [] });
});
