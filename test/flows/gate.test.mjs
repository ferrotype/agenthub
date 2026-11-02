import { startCodeHub as startHub } from '../code-fixture.mjs';
// The human gate: a run pauses at a structured review so the owner can amend, drop or add items before they are passed on.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const block = (o) => `Review follows.\n\`\`\`json\n${JSON.stringify(o, null, 1)}\n\`\`\``;
const review = (verdict, items) => ({ schema: 'review.v1', subject: 'code', verdict, summary: 'Summary of this review.', items, notes: null });
const item = (id, severity, title) => ({ id, severity, kind: 'bug', file: 'src/a.js', lines: [5], step: null, title, detail: 'Why it matters.', suggestion: 'Do this.' });
const runOf = (st, id) => st.runs.find((x) => x.id === id);
const pending = (st, sid) => (st.sessions.find((x) => x.id === sid)?.pendingCount || 0) >= 1;
const ctxOf = (r) => r.body?.hookSpecificOutput?.additionalContext || '';

async function toReview(H, run, I, R, prompt, report) {
  await H.hook('claude', I, 'UserPromptSubmit', { prompt });
  await H.hook('claude', I, 'Stop', { last_assistant_message: report });
  await H.until((s) => runOf(s, run.id)?.step === 'review' && pending(s, `codex:${R}`));
  await H.hook('codex', R, 'UserPromptSubmit', { prompt: `${prompt}-r` });
}

test('gate: pass with edits, owner approval, stop while paused', async () => {
  const H = await startHub();
  try {
    const I = 'g-i', R = 'g-r';
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', maxRounds: 4, humanReview: 'all' } })).body;
    await toReview(H, run, I, R, 'i1', 'first increment');
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', [item('r1', 'major', 'Null check missing'), item('r2', 'minor', 'Rename helper')])) });
    let st = await H.until((s) => runOf(s, run.id)?.status === 'paused');
    let R0 = runOf(st, run.id);
    assert.equal(R0.gate.step, 'review'); assert.equal(R0.gate.review.items.length, 2); assert.equal(R0.expecting, null);
    const stale = await H.api(`/api/runs/${run.id}/gate`, { action: 'approve', since: R0.gate.since - 1 });
    assert.equal(stale.status, 409, 'a decision for an older pause cannot approve this review');
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.gate.since, R0.gate.since);
    assert.ok(!pending(st, `claude:${I}`), 'nothing reaches the implementer while paused');
    assert.ok(st.alerts.some((a) => a.runId === run.id && /waits for your review/.test(a.title)));
    assert.equal((await H.api(`/api/sessions/claude:${I}/send`, { text: 'still fine' })).status, 200, 'ad-hoc messages still work');
    // the owner amends r1, drops r2 and adds a note
    const edited = { ...R0.gate.review, items: [{ ...R0.gate.review.items[0], title: 'Null check missing in parse()', severity: 'blocker' }, { ...R0.gate.review.items[1], dropped: true }] };
    const resumed = await H.api(`/api/runs/${run.id}/gate`, { action: 'pass', review: edited, note: 'r2 can wait', since: R0.gate.since });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body)); assert.equal(resumed.body.status, 'running'); assert.equal(resumed.body.step, 'implement');
    st = await H.until((s) => pending(s, `claude:${I}`));
    assert.equal(st.alerts.find((a) => a.key === `gate:${run.id}:${R0.gate.since}`)?.resolved?.by, 'review-finished', 'resuming clears the attention warning but keeps its history');
    const r = await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i2' });
    const ctx = ctxOf(r);
    assert.match(ctx, /Null check missing in parse\(\)/); assert.doesNotMatch(ctx, /Rename helper/); assert.match(ctx, /Owner note: r2 can wait/);
    R0 = runOf(st, run.id);
    const last = R0.artifacts.reviews.at(-1); assert.equal(last.editedBy, 'owner'); assert.deepEqual(last.edits, { removed: 1, added: 0, changed: 1 }); assert.equal(last.original.items.length, 2);
    assert.ok(R0.history.some((h) => h.event === 'resumed' && /1 removed, 1 changed/.test(h.note)));
    assert.equal(R0.history.filter((h) => h.event === 'routed').at(-1).route.by, 'owner');
    // next round: the owner decides the remaining nit does not need another cycle
    await H.hook('claude', I, 'Stop', { last_assistant_message: 'fixed the null check' });
    await H.until((s) => runOf(s, run.id)?.step === 'review' && pending(s, `codex:${R}`));
    await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r2' });
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', [item('r3', 'nit', 'Comment typo')])) });
    await H.until((s) => runOf(s, run.id)?.status === 'paused');
    const ok = await H.api(`/api/runs/${run.id}/gate`, { action: 'approve', note: 'good enough' });
    assert.equal(ok.status, 200); assert.equal(ok.body.status, 'done'); assert.equal(ok.body.outcome, 'approved');
    assert.equal(ok.body.artifacts.reviews.at(-1).verdict, 'approve');
    // a second run: stop while paused, bad actions refused
    const I2 = 'g-i2', R2 = 'g-r2';
    await H.hook('claude', I2, 'SessionStart', { source: 'startup' }); await H.hook('codex', R2, 'SessionStart', { source: 'startup' });
    const run2 = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I2}`, reviewer: `codex:${R2}` }, params: { task: 'T2', humanReview: 'all' } })).body;
    await toReview(H, run2, I2, R2, 'j1', 'done');
    await H.hook('codex', R2, 'Stop', { last_assistant_message: block(review('changes_requested', [item('q1', 'major', 'Something')])) });
    await H.until((s) => runOf(s, run2.id)?.status === 'paused');
    assert.equal((await H.api(`/api/runs/${run2.id}/gate`, { action: 'dance' })).status, 400);
    const stopped = await H.api(`/api/runs/${run2.id}/stop`, {});
    assert.equal(stopped.body.status, 'stopped'); assert.equal(stopped.body.gate, null);
    assert.equal((await H.api(`/api/runs/${run2.id}/gate`, { action: 'pass' })).status, 409, 'nothing to resume');
  } finally { await H.stop(); }
});

test('gate: return sends the owner note to the reviewer and waits at the same step; an invalid edit is refused', async () => {
  const H = await startHub();
  try {
    const I = 'gr-i', R = 'gr-r';
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', humanReview: 'all' } })).body;
    await toReview(H, run, I, R, 'i1', 'increment');
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', [item('r1', 'major', 'Vague finding')])) });
    let st = await H.until((s) => runOf(s, run.id)?.status === 'paused');
    const bad = await H.api(`/api/runs/${run.id}/gate`, { action: 'pass', review: { ...runOf(st, run.id).gate.review, items: [] } });
    assert.equal(bad.status, 400); assert.match(bad.body.error, /needs at least one item/);
    const back = await H.api(`/api/runs/${run.id}/gate`, { action: 'return', note: 'Which function? Give the line.' });
    assert.equal(back.status, 200); assert.equal(back.body.status, 'running'); assert.equal(back.body.step, 'review'); assert.equal(back.body.expecting.sessionId, `codex:${R}`);
    st = await H.until((s) => pending(s, `codex:${R}`));
    const r = await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r2' });
    assert.match(ctxOf(r), /Which function\? Give the line\./); assert.match(ctxOf(r), /review\.v1/);
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('approve', [])) });
    st = await H.until((s) => runOf(s, run.id)?.status === 'paused');
    assert.equal(runOf(st, run.id).gate.review.verdict, 'approve', 'an approve also waits for the owner when the gate is on');
    const done = await H.api(`/api/runs/${run.id}/gate`, { action: 'pass' });
    assert.equal(done.body.status, 'done'); assert.equal(done.body.outcome, 'approved');
  } finally { await H.stop(); }
});

test('gate: plan-implement-review with humanReview=plan pauses plan reviews only', async () => {
  const H = await startHub();
  try {
    const P = 'gp-p', I = 'gp-i', R = 'gp-r';
    for (const [a, id] of [['claude', P], ['claude', I], ['codex', R]]) await H.hook(a, id, 'SessionStart', { source: 'startup' });
    const plan = { schema: 'plan.v1', title: 'Gate plan', goal: 'Verify the gate on plan reviews.', assumptions: [], steps: [{ id: 's1', title: 'Only step', files: [{ path: 'a.js', change: 'edit' }], details: 'd', verify: 'npm test', dependsOn: [] }], verification: ['npm test'], risks: [], openQuestions: [] };
    const run = (await H.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: `claude:${P}`, implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', humanReview: 'plan-all' } })).body;
    await H.hook('claude', P, 'UserPromptSubmit', { prompt: 'p1' });
    await H.hook('claude', P, 'Stop', { last_assistant_message: `Plan:\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`` });
    await H.until((s) => runOf(s, run.id)?.step === 'plan-review' && pending(s, `codex:${R}`));
    await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r1' });
    await H.hook('codex', R, 'Stop', { last_assistant_message: block({ ...review('approve', []), subject: 'plan' }) });
    let st = await H.until((s) => runOf(s, run.id)?.status === 'paused');
    assert.equal(runOf(st, run.id).gate.step, 'plan-review');
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'pass' })).body.step, 'implement');
    await H.until((s) => pending(s, `claude:${I}`));
    await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i1' });
    await H.hook('claude', I, 'Stop', { last_assistant_message: 'implemented' });
    await H.until((s) => runOf(s, run.id)?.step === 'review' && pending(s, `codex:${R}`));
    await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r2' });
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('approve', [])) });
    st = await H.until((s) => runOf(s, run.id)?.status === 'done');
    assert.equal(runOf(st, run.id).outcome, 'approved', 'code reviews are not gated with humanReview=plan');
  } finally { await H.stop(); }
});

// ---- findings from the review of PR #8
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('gate review: bindings stay reserved while paused; a bad advance keeps the gate; each pause raises its own alert; pass routes under the round budget', async () => {
  const H = await startHub();
  try {
    const I = 'gb-i', R = 'gb-r';
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', maxRounds: 2, humanReview: 'all' } })).body;
    await toReview(H, run, I, R, 'i1', 'increment');
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', [item('r1', 'major', 'Needs work')])) });
    let st = await H.until((s) => runOf(s, run.id)?.status === 'paused');
    // the paused run still owns its sessions
    const dup = await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T2' } });
    assert.equal(dup.status, 409, 'sessions of a paused run cannot be bound again');
    assert.equal(st.sessions.find((x) => x.id === `claude:${I}`).runId, run.id);
    // an advance to an unknown step is refused and leaves the gate in place
    assert.equal((await H.api(`/api/runs/${run.id}/advance`, { stepId: 'nope' })).status, 400);
    st = (await H.api('/api/state')).body; assert.equal(runOf(st, run.id).status, 'paused'); assert.ok(runOf(st, run.id).gate, 'gate kept');
    // acknowledge the alert, return the review; the revised review must raise a fresh alert
    const first = st.alerts.find((a) => a.runId === run.id && /waits for your review/.test(a.title)); assert.ok(first, 'first gate alert');
    assert.equal((await H.api(`/api/alerts/${first.id}/ack`, {})).status, 200);
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'return', note: 'name the function' })).status, 200);
    await H.until((s) => pending(s, `codex:${R}`));
    await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r2' });
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', [item('r2', 'major', 'parse() lacks a null check')])) });
    st = await H.until((s) => runOf(s, run.id)?.status === 'paused' && runOf(s, run.id).history.filter((h) => h.event === 'paused').length >= 2);
    const gateAlerts = st.alerts.filter((a) => a.runId === run.id && /waits for your review/.test(a.title));
    assert.equal(gateAlerts.length, 2, 'one alert per pause'); assert.ok(gateAlerts.some((a) => !a.acked), 'the new one is unacknowledged');
    // Passing findings returns to Implement; the next substantive review exhausts the budget.
    const passed = await H.api(`/api/runs/${run.id}/gate`, { action: 'pass' });
    assert.equal(passed.status, 200, JSON.stringify(passed.body));
    assert.equal(passed.body.step, 'implement');
    await toReview(H, run, I, R, 'i2', 'fixed');
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', [item('r3', 'major', 'Still broken')])) });
    st = await H.until(s => runOf(s, run.id)?.status === 'paused');
    assert.equal(runOf(st, run.id).gate.route.by, 'exhausted', 'the owner still sees final-round findings before exhaustion');
    const ended = (await H.api(`/api/runs/${run.id}/gate`, { action: 'pass' })).body;
    assert.equal(ended.step, 'exhausted'); assert.equal(ended.outcome, 'failed'); assert.equal(ended.gate, null, 'passing final findings respects the round budget');
  } finally { await H.stop(); }
});

test('final-round findings pause for the owner, whose approval can finish the run', async () => {
  const H = await startHub();
  try {
    const I = 'gf-i', R = 'gf-r';
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', maxRounds: 1, humanReview: 'findings' } })).body;
    await toReview(H, run, I, R, 'i1', 'increment');
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', [item('final', 'minor', 'Final-round nit')])) });
    const paused = runOf(await H.until(s => runOf(s, run.id)?.status === 'paused'), run.id);
    assert.equal(paused.gate.route.by, 'exhausted'); assert.equal(paused.gate.review.items[0].id, 'final');
    const approved = await H.api(`/api/runs/${run.id}/gate`, { action: 'approve', since: paused.gate.since });
    assert.equal(approved.status, 200); assert.equal(approved.body.status, 'done'); assert.equal(approved.body.outcome, 'approved');
  } finally { await H.stop(); }
});

test('gate review: a hub restart while paused keeps the run paused and its sessions bound; later messages carry the run id', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-gate-restart-'));
  const I = 'gs-i', R = 'gs-r';
  let H = await startHub({ home });
  let run;
  try {
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', maxRounds: 3, humanReview: 'all' } })).body;
    await toReview(H, run, I, R, 'i1', 'increment');
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', [item('r1', 'major', 'Needs work')])) });
    await H.until((s) => runOf(s, run.id)?.status === 'paused');
    await new Promise((r) => setTimeout(r, 400)); // store debounce
  } finally { await H.stop(); }
  H = await startHub({ home });
  try {
    const st = (await H.api('/api/state')).body;
    const R0 = runOf(st, run.id);
    assert.equal(R0.status, 'paused'); assert.ok(R0.gate, 'gate restored');
    assert.equal(st.sessions.find((x) => x.id === `claude:${I}`).runId, run.id, 'implementer still bound');
    assert.equal(st.sessions.find((x) => x.id === `codex:${R}`).runId, run.id, 'reviewer still bound');
    const passed = await H.api(`/api/runs/${run.id}/gate`, { action: 'pass', note: 'go' });
    assert.equal(passed.status, 200, JSON.stringify(passed.body)); assert.equal(passed.body.step, 'implement');
    await H.until((s) => pending(s, `claude:${I}`));
    await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'after the restart' });
    await H.hook('claude', I, 'Stop', { last_assistant_message: 'fixed after the restart' });
    await H.until((s) => runOf(s, run.id)?.step === 'review');
    const msgs = JSON.stringify((await H.api(`/api/runs/${run.id}/messages`)).body);
    assert.ok(msgs.includes('after the restart') && msgs.includes('fixed after the restart'), 'messages after the resume belong to the run');
  } finally { await H.stop(); }
});

test('gate modes: "findings" pauses only when the review has something to act on; select params are validated', async () => {
  const H = await startHub();
  try {
    const I = 'gm-i', R = 'gm-r';
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    const bad = await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', humanReview: 'sometimes' } });
    assert.equal(bad.status, 400); assert.match(bad.body.error, /humanReview must be one of off, findings, all/);
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', maxRounds: 3, humanReview: 'findings' } })).body;
    assert.equal(run.params.humanReview, 'findings');
    await toReview(H, run, I, R, 'i1', 'increment one');
    // an approval without items does not pause: the run finishes
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('approve', [])) });
    let st = await H.until((s) => runOf(s, run.id)?.status === 'done');
    assert.equal(runOf(st, run.id).outcome, 'approved');
    // a review with findings pauses
    const I2 = 'gm-i2', R2 = 'gm-r2';
    await H.hook('claude', I2, 'SessionStart', { source: 'startup' }); await H.hook('codex', R2, 'SessionStart', { source: 'startup' });
    const run2 = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I2}`, reviewer: `codex:${R2}` }, params: { task: 'T2', maxRounds: 3, humanReview: 'findings' } })).body;
    await toReview(H, run2, I2, R2, 'j1', 'increment');
    await H.hook('codex', R2, 'Stop', { last_assistant_message: block(review('changes_requested', [item('f1', 'minor', 'Small thing')])) });
    st = await H.until((s) => runOf(s, run2.id)?.status === 'paused');
    assert.equal(runOf(st, run2.id).gate.review.items.length, 1);
    await H.api(`/api/runs/${run2.id}/stop`, {});
  } finally { await H.stop(); }
});
