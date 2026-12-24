import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Brain, ACTIVE_SUMMARY_INTERVAL_MS as INTERVAL } from '../../server/brain/brain.mjs';
import { agentNotification, summaryIsStale, messagePresentation } from '../../ui/lib/message.js';

function fixture() {
  let at = 1_000_000;
  const session = { id: 'claude:active', sessionId: 'active', agent: 'claude', status: 'working', lastEventAt: at - 1,
    messages: [{ id: 1, kind: 'assistant', text: 'READY' }, { id: 2, kind: 'tool', text: 'Bash: compare responsive layouts' }],
    summary: { ts: at - INTERVAL - 1, headline: 'Waiting for instructions', state: 'idle' } };
  const calls = [], hub = { sessions: { [session.id]: session }, runs: {}, save() {}, emit() {}, alert() {}, log() {} };
  const llm = { enabled: true, modelSpec: 'test/summary', async askJson(prompt) { calls.push(prompt); return { headline: 'Comparing layouts', state: 'implementing', summary: 'Responsive work is in progress.' }; } };
  const brain = new Brain(hub, llm, { clock: () => at });
  brain.markDirty = () => {};
  return { session, calls, hub, llm, brain, tick: (ms) => { at += ms; return at; } };
}

test('an active turn refreshes without Stop; includes tool activity, task and assistant progress, excludes thinking', async (t) => {
  const f = fixture(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-summary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  f.session.transcriptPath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(f.session.transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'text', text: 'Checking 320px overflow next.' }, { type: 'thinking', thinking: 'PRIVATE_REASONING_EXCLUDED' },
  ] } }) + '\n');
  f.session.runId = 'run'; f.hub.runs.run = { step: 'implement', params: { task: 'Match the captured design' } };
  await f.brain.refreshActive();
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0], /compare responsive layouts/);
  assert.match(f.calls[0], /Checking 320px overflow/);
  assert.match(f.calls[0], /Current flow step: implement/);
  assert.match(f.calls[0], /Match the captured design/);
  assert.doesNotMatch(f.calls[0], /PRIVATE_REASONING_EXCLUDED/);
  assert.equal(f.session.summary.liveStatus, 'working');
  assert.equal(f.session.summary.sourceAt, 1_000_000);
});

test('what the agent wrote reaches the summary model without the session\'s own handle, ticket and proof', async (t) => {
  const f = fixture(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-summary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const secrets = ['proof', 'session', 'bootstrap'].map((kind) => `agenthub-${kind}:Zm9vYmFyMTIz.c2VjcmV0LXNpZ25hdHVyZQ`);
  const texts = [...secrets.map((secret) => `Answering with "${secret}" now.`),
    `${'x'.repeat(470)} then ${secrets[0]}`]; // cut to 500 characters, this one would no longer look like a proof
  f.session.transcriptPath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(f.session.transcriptPath, texts.map((text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n').join(''));
  await f.brain.refreshActive();
  assert.match(f.calls[0], /Answering with "agenthub-proof:…" now\./, 'the text itself is still there');
  assert.match(f.calls[0], /agenthub-session:…[^]*agenthub-bootstrap:…/);
  assert.doesNotMatch(f.calls[0], /Zm9v|c2VjcmV0/);
});

test('active summaries are throttled and unchanged or idle sessions are not refreshed', async () => {
  const f = fixture(); await f.brain.refreshActive();
  f.session.lastEventAt = f.tick(1000);
  await f.brain.refreshActive(); assert.equal(f.calls.length, 1);
  f.tick(INTERVAL); await f.brain.refreshActive(); assert.equal(f.calls.length, 2);
  f.tick(INTERVAL); await f.brain.refreshActive(); assert.equal(f.calls.length, 2, 'no new activity');
  f.session.lastEventAt = f.tick(1); f.session.status = 'idle';
  await f.brain.refreshActive(); assert.equal(f.calls.length, 2);
  f.session.status = 'working'; f.session.helper = true;
  await f.brain.refreshActive(); assert.equal(f.calls.length, 2);
  f.session.helper = false; f.llm.enabled = false;
  await f.brain.refreshActive(); assert.equal(f.calls.length, 2);
});

test('a new review sees the owner decision and implementation handoff, not just its old question', async () => {
  const f = fixture();
  f.session.launch = { runId: 'run' };
  f.session.summary.openQuestions = ['Should the booking band remain?'];
  f.hub.runs.run = { id: 'run', bindings: { reviewer: f.session.id }, status: 'running', step: 'review', gate: null,
    artifacts: { reviews: [{ step: 'review', round: 1, editedBy: 'owner',
      original: { notes: 'ORIGINAL_REVIEW_MUST_NOT_OVERRIDE_OWNER' },
      value: { verdict: 'revise', notes: 'Owner decided: restore the reference layout; keep booking behind a link.',
        items: [{ id: 'r3', title: 'Contact layout', suggestion: 'Preserve the existing #book entry.' }] } }] },
    history: [{ event: 'message', step: 'fix', role: 'implementer', message: 'Contact composition fixed; booking link and no-script route verified.' }] };
  await f.brain.refreshActive();
  assert.match(f.calls[0], /Current owner gate: none/);
  assert.match(f.calls[0], /Owner decided: restore the reference layout/);
  assert.match(f.calls[0], /Preserve the existing #book entry/);
  assert.match(f.calls[0], /Contact composition fixed/);
  assert.doesNotMatch(f.calls[0], /ORIGINAL_REVIEW_MUST_NOT_OVERRIDE_OWNER/);
  f.hub.runs.run.status = 'done'; f.hub.runs.run.outcome = 'approved'; f.hub.runs.run.endedAt = f.tick(10);
  f.hub.runs.run.artifacts.reviews.push({ step: 'review', round: 2, value: { verdict: 'approve', summary: 'All findings resolved.', items: [] } });
  await f.brain.summarize(f.session);
  assert.match(f.calls[1], /Status: done; outcome: approved/);
  assert.match(f.calls[1], /All findings resolved/);
  f.session.messages.push({ id: 3, kind: 'user', text: 'Implement an unrelated payment feature.', ts: f.tick(10) });
  await f.brain.summarize(f.session);
  assert.doesNotMatch(f.calls[2], /Current flow step|Owner decided: restore the reference layout/);
  assert.match(f.calls[2], /No current flow context/);
  // Repeated refreshes must not resurrect the old run after the first summary without it.
  await f.brain.summarize(f.session);
  assert.doesNotMatch(f.calls[3], /Current flow step/);
});

test('new work after completion does not inherit the old run even before its first final summary', async () => {
  const f = fixture(); f.session.launch = { runId: 'old' };
  f.hub.runs.old = { id: 'old', status: 'done', endedAt: 900_000, step: 'finish', params: { task: 'OLD_FLOW_TASK' } };
  f.session.messages.push({ id: 3, kind: 'user', ts: 999_999, text: 'Start the unrelated task.' });
  await f.brain.summarize(f.session);
  assert.doesNotMatch(f.calls[0], /OLD_FLOW_TASK/);
});

test('one active summary job at a time, with failure backoff', async () => {
  const f = fixture(); let release;
  f.llm.askJson = async (prompt) => { f.calls.push(prompt); await new Promise((r) => { release = r; }); throw Error('offline'); };
  const first = f.brain.refreshActive();
  await f.brain.refreshActive(); assert.equal(f.calls.length, 1);
  release(); await first;
  await f.brain.refreshActive(); assert.equal(f.calls.length, 1, 'failed requests do not retry every poll');
  f.llm.askJson = async (prompt) => { f.calls.push(prompt); return { headline: 'Recovered' }; };
  f.tick(INTERVAL); await f.brain.refreshActive(); assert.equal(f.calls.length, 2);
});

test('a final response arriving during a summary gets a fresh summary after the in-flight one', async () => {
  const f = fixture(); let release;
  f.llm.askJson = async (prompt) => { f.calls.push(prompt); if (f.calls.length === 1) await new Promise((r) => { release = r; }); return { headline: f.calls.length === 1 ? 'Working' : 'Work finished' }; };
  const first = f.brain.summarize(f.session);
  f.session.messages.push({ id: 3, kind: 'assistant', text: 'Finished and verified the change.' });
  f.session.status = 'idle'; f.session.lastEventAt = f.tick(100);
  const final = f.brain.summarize(f.session);
  release(); await Promise.all([first, final]);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1], /Finished and verified the change/);
  assert.equal(f.session.summary.headline, 'Work finished');
});

test('a failed background snapshot cannot discard the final summary or its owner alert', async () => {
  const f = fixture(); let release; const alerts = [];
  f.hub.alert = (a) => alerts.push(a);
  f.llm.askJson = async (prompt) => { f.calls.push(prompt); if (f.calls.length === 1) { await new Promise((r) => { release = r; }); throw Error('temporary failure'); } return { headline: 'Owner decision needed', needsHuman: true }; };
  const background = f.brain.refreshActive();
  f.session.messages.push({ id: 3, kind: 'assistant', text: 'Please choose the target environment.' });
  f.session.status = 'idle'; f.session.lastEventAt = f.tick(10);
  const final = f.brain.summarize(f.session);
  release(); await Promise.all([background, final]);
  assert.equal(f.calls.length, 2); assert.equal(f.session.summary.headline, 'Owner decision needed');
  assert.equal(alerts.length, 1);
});

test('working snapshots cannot raise owner alerts, including a snapshot finishing after Stop', async () => {
  const f = fixture(); let release; const alerts = [];
  f.hub.alert = (a) => alerts.push(a);
  f.llm.askJson = async () => { await new Promise((r) => { release = r; }); return { needsHuman: true }; };
  const background = f.brain.refreshActive(); f.session.status = 'idle'; release(); await background;
  assert.equal(alerts.length, 0);
  f.llm.askJson = async () => ({ needsHuman: true });
  f.session.status = 'working'; await f.brain.summarize(f.session); assert.equal(alerts.length, 0);
  f.session.status = 'idle'; await f.brain.summarize(f.session); assert.equal(alerts.length, 1);
});

test('notification formatting does not infer flow provenance from a quoted prefix', () => {
  const text = '<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>Stop hook blocking error from command "Stop": [agent-hub] Read the complete instruction.</system-reminder>';
  const m = { kind: 'user', text };
  assert.equal(agentNotification(m, 'claude').label, 'Hook delivery');
  assert.equal(agentNotification(m, 'codex'), null);
  assert.equal(agentNotification({ ...m, text: 'Please explain this quote: ' + text }, 'claude'), null);
  assert.equal(agentNotification({ ...m, text: '[agent-hub] a human quote' }, 'claude'), null);
  assert.equal(messagePresentation(m).automatic, false, 'formatting is not persisted flow attribution');
  assert.equal(agentNotification({ ...m, text: '<task-notification><summary>Background check completed</summary></task-notification>' }, 'claude').label, 'Agent notification');
});

test('summary freshness compares source time and live state, not the old inferred idle label', () => {
  const s = { status: 'working', statusAt: 300, lastEventAt: 400, summary: { ts: 100, state: 'idle' } };
  assert.equal(summaryIsStale(s, INTERVAL + 101), true);
  s.summary = { ts: 390, sourceAt: 380, liveStatus: 'working' };
  assert.equal(summaryIsStale(s, 401), false);
  s.status = 'idle'; s.statusAt = 410;
  assert.equal(summaryIsStale(s, 411), false);
  s.summary.needsHuman = true; s.summary.liveStatus = 'idle'; s.lastEventAt = 60_000;
  assert.equal(summaryIsStale(s, INTERVAL + 1000), false, 'idle_prompt is not new work and must not hide an open question');
  s.status = 'ended'; s.statusAt = 70_000;
  assert.equal(summaryIsStale(s, INTERVAL + 1000), false, 'ending an idle session does not invalidate its summary');
});
