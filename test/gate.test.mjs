// The human gate: a run pauses at a structured review so the owner can amend, drop or add items before they are passed on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startHub } from './helpers.mjs';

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
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', maxRounds: 4, humanReview: true } })).body;
    await toReview(H, run, I, R, 'i1', 'first increment');
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', [item('r1', 'major', 'Null check missing'), item('r2', 'minor', 'Rename helper')])) });
    let st = await H.until((s) => runOf(s, run.id)?.status === 'paused');
    let R0 = runOf(st, run.id);
    assert.equal(R0.gate.step, 'review'); assert.equal(R0.gate.review.items.length, 2); assert.equal(R0.expecting, null);
    assert.ok(!pending(st, `claude:${I}`), 'nothing reaches the implementer while paused');
    assert.ok(st.alerts.some((a) => a.runId === run.id && /waits for your review/.test(a.title)));
    assert.equal((await H.api(`/api/sessions/claude:${I}/send`, { text: 'still fine' })).status, 200, 'ad-hoc messages still work');
    // the owner amends r1, drops r2 and adds a note
    const edited = { ...R0.gate.review, items: [{ ...R0.gate.review.items[0], title: 'Null check missing in parse()', severity: 'blocker' }, { ...R0.gate.review.items[1], dropped: true }] };
    const resumed = await H.api(`/api/runs/${run.id}/gate`, { action: 'pass', review: edited, note: 'r2 can wait' });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body)); assert.equal(resumed.body.status, 'running'); assert.equal(resumed.body.step, 'fix');
    st = await H.until((s) => pending(s, `claude:${I}`));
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
    const run2 = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I2}`, reviewer: `codex:${R2}` }, params: { task: 'T2', humanReview: true } })).body;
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
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', humanReview: true } })).body;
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
    const run = (await H.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: `claude:${P}`, implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', humanReview: 'plan' } })).body;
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
