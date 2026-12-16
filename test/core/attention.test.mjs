import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attentionResolutions, stallActivity } from '../../server/core/attention.mjs';
import { Brain } from '../../server/brain/brain.mjs';

const alert = (id, key, extra = {}) => ({ id, key, ts: 100, acked: false, sessionId: 's', runId: 'r', ...extra });
const session = (extra = {}) => ({ id: 's', agent: 'claude', status: 'working', lastEventAt: 110, ...extra });
const resolved = (alerts, s, r) => Object.fromEntries(attentionResolutions(alerts, s ? { s } : {}, r ? { r } : {}));

test('attention retains current conditions, unknown records, and existing resolutions', () => {
  const a = [alert('human', 'needs-human:s:1'), alert('permission', 'perm:s:1'), alert('unknown', 'other'), alert('done', 'needs-human:s:0', { resolved: { by: 'owner' } })];
  assert.deepEqual(resolved(a, session({ attention: { type: 'permission_prompt' }, summary: { ts: 110, needsHuman: true } })), {});
  assert.deepEqual(resolved(a), {}, 'missing sessions are not evidence that a condition cleared');
});

test('summary alerts resolve on fresh evidence, collapse duplicates and preserve acknowledgments', () => {
  const a = [alert('old', 'needs-human:s:1'), alert('new', 'needs-human:s:2', { ts: 120, acked: true })];
  assert.deepEqual(resolved(a, session({ summary: { ts: 200, sourceAt: 90, needsHuman: false } })), { old: 'attention-superseded' }, 'a delayed result cannot clear a newer alert');
  assert.deepEqual(resolved(a, session({ summary: { ts: 200, sourceAt: 130, needsHuman: false } })), { new: 'summary-cleared', old: 'summary-cleared' });
  assert.equal(a[1].acked, true);
  assert.deepEqual(resolved(a, session({ status: 'ended' })), { new: 'session-ended', old: 'session-ended' });
  assert.deepEqual(resolved([a[0]], session({ helper: true })), { old: 'helper-hidden' });
});

test('review alerts survive their own pause and resolve on resume or a later gate', () => {
  const a = [alert('gate', 'gate:r:90')], r = { id: 'r', status: 'paused', gate: { since: 90 } };
  assert.deepEqual(resolved(a, null, r), {});
  for (const next of [{ ...r, status: 'running' }, { ...r, gate: { since: 110 } }, { ...r, gate: { since: 90, kind: 'checks' } }]) {
    assert.deepEqual(resolved(a, null, next), { gate: 'review-finished' });
  }
});

test('desktop startup notices resolve per registered role or when the attempt ends', () => {
  const a = [alert('i', 'launch-link:r:implementer'), alert('p', 'launch-link:r:planner')];
  const r = { id: 'r', status: 'starting', launch: { implementer: { state: 'registered' }, planner: { state: 'assisted' } } };
  assert.deepEqual(resolved(a, null, r), { i: 'session-registered' });
  assert.deepEqual(resolved(a, null, { ...r, status: 'failed' }), { i: 'session-registered', p: 'startup-finished' });
});

test('turn failure alerts clear on a later reply, never on a late tool or a READY turn', () => {
  const a = [alert('failed', 'turn-failed:s:1')];
  const messages = [
    { ts: 90, kind: 'assistant', text: 'Previous reply' },
    { ts: 110, kind: 'tool', text: 'Read' },
    { ts: 120, kind: 'assistant', text: 'READY', meta: { launchReady: true } },
    { ts: 130, kind: 'progress', text: 'Retrying' },
  ];
  assert.deepEqual(resolved(a, session({ messages })), {});
  messages.push({ ts: 140, kind: 'assistant', text: 'Completed' });
  assert.deepEqual(resolved(a, session({ messages })), { failed: 'turn-recovered' });
  assert.deepEqual(resolved(a, null, { id: 'r', status: 'stopped' }), { failed: 'run-progressed' });
});

test('connection notices follow the verified role and session or the end of their run', () => {
  const a = [alert('waiting', 'mcp-connect:r:worker:100'), alert('failure', 'connect:r:worker:permission-denied:2')];
  const r = { id: 'r', status: 'running', bindings: { worker: 's' }, capabilities: {} };
  for (const cap of [{}, { sessionId: 's', verifiedAt: 80 }, { sessionId: 'other', verifiedAt: 150 }, { sessionId: 's', verifiedAt: 150, revokedAt: 155 }]) {
    r.capabilities.worker = cap;
    assert.deepEqual(resolved(a, session(), r), {});
  }
  assert.deepEqual(resolved(a, null, { ...r, status: 'failed' }), { waiting: 'run-progressed', failure: 'run-progressed' });
  r.capabilities.worker = { sessionId: 's', verifiedAt: 160 };
  assert.deepEqual(resolved(a, session(), r), { waiting: 'verified', failure: 'verified' });
});

test('queue notices resolve only when their original entry starts or the outstanding message is handed over', () => {
  const alerts = [alert('old', 'codex-queue-ended:s:r'), alert('new', 'unreachable:s:19')];
  const s = session({ messages: [{ id: 18, deliveredAt: 110 }, { id: 19 }], codexQueued: [
    { state: 'started', items: [{ runId: 'other', ended: true }] },
    { state: 'queued', items: [{ runId: 'r', ended: true }] },
  ] });
  assert.deepEqual(resolved(alerts, s), {});
  s.codexQueued[1].state = 'started';
  assert.deepEqual(resolved(alerts, s), { old: 'codex-queue-started' });
  s.messages[1].deliveredAt = 140;
  assert.deepEqual(resolved(alerts, s), { old: 'codex-queue-started', new: 'message-delivered' });
});

test('stall alerts measure inactivity, including legacy keys, and resolve when work resumes', () => {
  const r = { id: 'r', status: 'running', expecting: { since: 10, sessionId: 's' } };
  const a = [alert('legacy', 'stall:r:10'), alert('current', 'stall:r:10:20')];
  assert.equal(stallActivity(r, { s: session() }), 110);
  assert.equal(stallActivity(r, {}), 10);
  assert.deepEqual(resolved(a, session({ lastEventAt: 90 }), r), {});
  assert.deepEqual(resolved(a, session(), r), { legacy: 'session-progressed', current: 'session-progressed' });
  assert.deepEqual(resolved(a, session(), { ...r, status: 'done' }), { legacy: 'run-progressed', current: 'run-progressed' });
  assert.deepEqual(resolved(a, session(), { ...r, expecting: { since: 101 } }), { legacy: 'run-progressed', current: 'run-progressed' });
});

test('permission alerts clear only after progress or session end', () => {
  const a = [alert('p', 'perm:s:1')];
  assert.deepEqual(resolved(a, session({ lastEventAt: 90 })), {});
  assert.deepEqual(resolved(a, session()), { p: 'permission-cleared' });
  assert.deepEqual(resolved(a, session({ status: 'ended', attention: { type: 'permission_prompt' } })), { p: 'permission-cleared' });
});

test('repeated summaries raise one attention notice, then a new one after the condition clears', async () => {
  let at = 1000, needsHuman = true;
  const s = session({ sessionId: 's', status: 'idle', messages: [{ kind: 'assistant', text: 'A decision is needed.' }] });
  const hub = { sessions: { s }, runs: {}, alerts: [], save() {}, emit() {}, log() {},
    alert(a) { this.alerts.push({ ...a, id: String(this.alerts.length), ts: at }); },
    reconcileAttentionAlerts() { for (const [id, by] of attentionResolutions(this.alerts, this.sessions, this.runs)) this.alerts.find((a) => a.id === id).resolved = { by }; },
  };
  const brain = new Brain(hub, { enabled: true, modelSpec: 'test', async askJson() { return { headline: 'Decision', needsHuman }; } }, { clock: () => at });
  brain.markDirty = () => {};
  await brain.summarize(s); at += 10; hub.alerts[0].acked = true;
  await brain.summarize(s); assert.equal(hub.alerts.length, 1, 'acknowledged active conditions do not repeat');
  needsHuman = false; at += 10; await brain.summarize(s);
  assert.equal(hub.alerts[0].resolved.by, 'summary-cleared'); assert.equal(hub.alerts[0].acked, true);
  needsHuman = true; at += 10; await brain.summarize(s); assert.equal(hub.alerts.length, 2);
  s.helper = true; at += 10; await brain.summarize(s); assert.equal(hub.alerts.length, 2);
});
