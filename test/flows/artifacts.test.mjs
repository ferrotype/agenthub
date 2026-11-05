import { startCodeHub as startHub } from '../code-fixture.mjs';
// Structured artifacts: schema checks, field routing, the rewritten plan flow and the design-review flow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { } from '../helpers.mjs';
import { loadSchemas, validate, consistency, extractJson, renderArtifact } from '../../server/flows/schema.mjs';

const S = loadSchemas();
const block = (o, prose = 'Here it is.') => `${prose}\n\`\`\`json\n${JSON.stringify(o, null, 1)}\n\`\`\``;
const plan = (title, n = 2) => ({ schema: 'plan.v1', title, goal: 'Make the thing work end to end.', assumptions: ['tests exist'], steps: Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}`, title: `Step ${i + 1} ${title}`, files: [{ path: `src/f${i + 1}.js`, change: 'edit it' }], details: 'do the thing', verify: 'npm test', dependsOn: i ? [`s${i}`] : [] })), verification: ['npm test'], risks: [{ risk: 'none', mitigation: 'n/a' }], openQuestions: [] });
const review = (verdict, subject, items) => ({ schema: 'review.v1', subject, verdict, summary: 'Summary of this review.', items, notes: null });
const item = (id, severity, extra = {}) => ({ id, severity, kind: 'scope', file: null, lines: null, step: null, title: `Finding ${id}`, detail: 'Something to change here.', suggestion: 'Change it.', ...extra });
const design = (title) => ({ schema: 'design.v1', title, problem: 'The thing does not scale at all.', context: 'today it is a loop', constraints: ['no deps'], options: [{ name: 'queue', summary: 'use a queue', pros: ['simple'], cons: ['one more table'] }, { name: 'batch', summary: 'batch it', pros: [], cons: ['latency'] }], decision: { option: 'queue', rationale: 'simplest that works' }, components: [{ name: 'worker', responsibility: 'drain the queue', interfaces: ['POST /jobs'], files: ['server/worker.mjs'] }], dataFlow: ['request → queue', 'worker → db'], risks: [{ risk: 'backlog', mitigation: 'alert' }], openQuestions: [], acceptance: ['1000 jobs/min sustained'] });

test('validator: schema rules, cross-field rules, block extraction, rendering', () => {
  assert.deepEqual(validate(S.get('plan.v1'), plan('Okay plan')), []);
  const missing = validate(S.get('plan.v1'), { schema: 'plan.v1', title: 'x' });
  assert.ok(missing.some((e) => e.path === '$.steps' && /required/.test(e.message)));
  assert.ok(missing.some((e) => e.path === '$.title' && /at least 3/.test(e.message)));
  const badItem = validate(S.get('review.v1'), review('approve', 'code', [{ ...item('r1', 'huge'), lines: ['10'] }]));
  assert.ok(badItem.some((e) => e.path === '$.items[0].severity'));
  assert.ok(badItem.some((e) => e.path === '$.items[0].lines[0]' && /integer/.test(e.message)));
  assert.ok(consistency('review', review('approve', 'code', [item('r1', 'blocker')])).some((e) => e.path === '$.verdict'));
  assert.ok(consistency('review', review('changes_requested', 'code', [])).some((e) => e.path === '$.items'));
  assert.ok(consistency('plan', { steps: [{ id: 's1', dependsOn: ['s9'] }] }).some((e) => /unknown step "s9"/.test(e.message)));
  assert.ok(consistency('design', { options: [{ name: 'a' }], decision: { option: 'b' } }).some((e) => e.path === '$.decision.option'));
  assert.equal(extractJson('first\n```json\n{"a":1}\n```\nthen\n```json\n{"a":2}\n```\n').value.a, 2, 'last block wins');
  assert.equal(extractJson('{"bare": true}').value.bare, true);
  assert.equal(extractJson('no json here'), null);
  assert.equal(extractJson('```json\n{broken\n```\n```json\n{"ok":1}\n```').value.ok, 1, 'a later valid block is used');
  assert.match(renderArtifact('plan', plan('Rate limit')), /s1 — Step 1 Rate limit/);
  assert.match(renderArtifact('review', review('changes_requested', 'code', [item('r1', 'major', { file: 'a.js', lines: [3, 4] })])), /\[major\] \[scope\]\*\* a\.js:3-4 — Finding r1/);
  assert.match(renderArtifact('design', design('Queue')), /\*\*queue\*\* — simplest that works/);
});

const runOf = (st, id) => st.runs.find((x) => x.id === id);
const ctxOf = (r) => r.body?.hookSpecificOutput?.additionalContext || '';
const pending = (st, sid) => (st.sessions.find((x) => x.id === sid)?.pendingCount || 0) >= 1;
/** The run reached `step` and the prompt for it is in `sid`'s outbox (delivery is asynchronous). */
const reach = async (H, runId, step, sid) => { const st = await H.until((s) => runOf(s, runId)?.step === step && pending(s, sid)); assert.equal(runOf(st, runId)?.step, step, `reached ${step}`); assert.ok(pending(st, sid), `${sid} has the ${step} prompt`); return st; };
/** A step for the same session that just spoke comes back inside its Stop response (block + reason); otherwise it is queued. */
const followUp = async (H, runId, agent, id, stop, step, prompt) => {
  if (stop.body?.decision === 'block') { await H.until((s) => runOf(s, runId)?.step === step); return stop.body.reason; }
  await reach(H, runId, step, `${agent}:${id}`);
  return ctxOf(await H.hook(agent, id, 'UserPromptSubmit', { prompt }));
};
const finished = async (H, runId, sid) => { const st = await H.until((s) => runOf(s, runId)?.status === 'done' && pending(s, sid)); assert.equal(runOf(st, runId)?.status, 'done'); return st; };

test('plan-implement-review: structured plan, reviewer verdicts route by field, format failures loop back, artifacts kept', async () => {
  const H = await startHub();
  try {
    const P = 'pl-p', I = 'pl-i', R = 'pl-r';
    for (const [a, id] of [['claude', P], ['claude', I], ['codex', R]]) await H.hook(a, id, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: `claude:${P}`, implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'Add rate limiting', planRounds: 3, maxRounds: 2 } })).body;
    assert.equal(run.step, 'plan');
    let r = await H.hook('claude', P, 'UserPromptSubmit', { prompt: 'p1' });
    assert.match(ctxOf(r), /plan\.v1/, 'the planner gets the blueprint');
    // prose instead of the block → format step with the reason
    let stop = await H.hook('claude', P, 'Stop', { last_assistant_message: 'Here is my plan in prose: do A, then B, then test.' });
    assert.match(await followUp(H, run.id, 'claude', P, stop, 'plan', 'p2'), /no ```json block found/);
    // a valid plan → plan review; the reviewer sees the rendered plan and the review blueprint
    await H.hook('claude', P, 'Stop', { last_assistant_message: block(plan('Rate limit')) });
    let st = await reach(H, run.id, 'plan-review', `codex:${R}`);
    assert.equal(runOf(st, run.id).artifacts.plan.value.title, 'Rate limit');
    r = await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r1' });
    assert.match(ctxOf(r), /s1 — Step 1 Rate limit/); assert.match(ctxOf(r), /review\.v1/);
    // changes requested on the plan → replan, routed by the verdict field, items in the planner's prompt
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', 'plan', [item('r1', 'major', { step: 's2' })]), 'Some thoughts first.') });
    st = await reach(H, run.id, 'plan', `claude:${P}`);
    const routed = runOf(st, run.id).history.filter((h) => h.event === 'routed').at(-1);
    assert.equal(routed.route.by, 'field'); assert.equal(routed.route.to, 'plan');
    r = await H.hook('claude', P, 'UserPromptSubmit', { prompt: 'p3' });
    assert.match(ctxOf(r), /plan step s2 — Finding r1/); assert.match(ctxOf(r), /Plan: Rate limit/);
    await H.hook('claude', P, 'Stop', { last_assistant_message: block(plan('Rate limit v2', 3)) });
    st = await reach(H, run.id, 'plan-review', `codex:${R}`);
    r = await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r2' });
    assert.match(ctxOf(r), /Rate limit v2/);
    // approved plan → implementer gets the plan
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('approve', 'plan', [item('r2', 'nit', { step: 's1' })])) });
    st = await reach(H, run.id, 'implement', `claude:${I}`);
    r = await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i1' });
    assert.match(ctxOf(r), /Plan: Rate limit v2/); assert.match(ctxOf(r), /s3 — Step 3/);
    await H.hook('claude', I, 'Stop', { last_assistant_message: 'Implemented all three steps; tests pass.' });
    st = await reach(H, run.id, 'review', `codex:${R}`);
    r = await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r3' });
    assert.match(ctxOf(r), /Implemented all three steps/);
    // an invalid review (approve with a blocker) → review-format with the rule in the prompt
    stop = await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('approve', 'code', [item('c0', 'blocker', { file: 'src/f1.js', lines: [1] })])) });
    assert.match(await followUp(H, run.id, 'codex', R, stop, 'review', 'r4'), /approve cannot carry a blocker/);
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('approve', 'code', [item('c1', 'nit', { file: 'src/f1.js', lines: [10, 12] })])) });
    st = await finished(H, run.id, `claude:${I}`);
    const R0 = runOf(st, run.id);
    assert.equal(R0.outcome, 'approved'); assert.equal(R0.artifacts.reviews.length, 3); assert.equal(R0.artifacts.plan.value.steps.length, 3);
    assert.deepEqual(R0.artifacts.reviews.map((x) => x.verdict), ['changes_requested', 'approve', 'approve']);
    r = await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i2' });
    assert.match(ctxOf(r), /src\/f1\.js:10-12 — Finding c1/, 'the finish prompt carries the final review');
  } finally { await H.stop(); }
});

test('design-review: structured design, one revision, approval stores the design', async () => {
  const H = await startHub();
  try {
    const A = 'dr-a', R = 'dr-r';
    await H.hook('claude', A, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'design-review', bindings: { architect: `claude:${A}`, reviewer: `codex:${R}` }, params: { task: 'Scale the job runner', maxRounds: 2 } })).body;
    assert.equal(run.step, 'design');
    let r = await H.hook('claude', A, 'UserPromptSubmit', { prompt: 'a1' }); assert.match(ctxOf(r), /design\.v1/);
    await H.hook('claude', A, 'Stop', { last_assistant_message: block(design('Queue it')) });
    let st = await reach(H, run.id, 'design-review', `codex:${R}`);
    r = await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r1' }); assert.match(ctxOf(r), /Design: Queue it/); assert.match(ctxOf(r), /\*\*queue\*\* — simplest/);
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', 'design', [item('d1', 'major', { step: 'components' })])) });
    st = await reach(H, run.id, 'design', `claude:${A}`);
    r = await H.hook('claude', A, 'UserPromptSubmit', { prompt: 'a2' }); assert.match(ctxOf(r), /Finding d1/);
    await H.hook('claude', A, 'Stop', { last_assistant_message: block(design('Queue it, revised')) });
    st = await reach(H, run.id, 'design-review', `codex:${R}`);
    r = await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r2' });
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('approve', 'design', [])) });
    st = await finished(H, run.id, `claude:${A}`);
    const R0 = runOf(st, run.id);
    assert.equal(R0.outcome, 'approved'); assert.equal(R0.artifacts.design.value.title, 'Queue it, revised'); assert.equal(R0.artifacts.reviews.length, 2);
  } finally { await H.stop(); }
});

test('implement-review: a structured review routes by field; a plain verdict line still works', async () => {
  const H = await startHub();
  try {
    const I = 'ir-i2', R = 'ir-r2';
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', maxRounds: 3 } })).body;
    await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i1' });
    await H.hook('claude', I, 'Stop', { last_assistant_message: 'first increment done' });
    await reach(H, run.id, 'review', `codex:${R}`);
    let r = await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r1' }); assert.match(ctxOf(r), /review\.v1/);
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', 'code', [item('r1', 'major', { file: 'src/a.js', lines: [7] })])) });
    let st = await reach(H, run.id, 'implement', `claude:${I}`);
    assert.equal(runOf(st, run.id).history.filter((h) => h.event === 'routed').at(-1).route.by, 'field');
    r = await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i2' }); assert.match(ctxOf(r), /src\/a\.js:7 — Finding r1/);
    await H.hook('claude', I, 'Stop', { last_assistant_message: 'fixed r1' });
    await reach(H, run.id, 'review', `codex:${R}`);
    r = await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r2' });
    await H.hook('codex', R, 'Stop', { last_assistant_message: 'APPROVED — looks good now.' });
    st = await finished(H, run.id, `claude:${I}`);
    assert.equal(runOf(st, run.id).history.filter((h) => h.event === 'routed').at(-1).route.by, 'verdict');
  } finally { await H.stop(); }
});

// ---- findings from the review of PR #7
test('review findings: invalid artifact never approves through the regex; stale structured reviews do not resurface; approval on the last plan round proceeds', async () => {
  const H = await startHub();
  try {
    const I = 'rv-i', R = 'rv-r';
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', maxRounds: 4 } })).body;
    await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i1' });
    await H.hook('claude', I, 'Stop', { last_assistant_message: 'first increment' });
    await reach(H, run.id, 'review', `codex:${R}`);
    let r = await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r1' });
    // P1: "APPROVED" plus an invalid artifact (approve with a blocker) must go to format repair, not to finish
    let stop = await H.hook('codex', R, 'Stop', { last_assistant_message: `APPROVED\n${block(review('approve', 'code', [item('x1', 'blocker', { file: 'a.js', lines: [1] })]))}` });
    const repair = await followUp(H, run.id, 'codex', R, stop, 'review', 'r2');
    assert.match(repair, /approve cannot carry a blocker/);
    let st = (await H.api('/api/state')).body; assert.equal(runOf(st, run.id).status, 'running'); assert.equal(runOf(st, run.id).step, 'review');
    // a structured changes_requested (OLD) → fix
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', 'code', [item('old1', 'major', { title: 'OLD finding' })])) });
    st = await reach(H, run.id, 'implement', `claude:${I}`);
    r = await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i2' }); assert.match(ctxOf(r), /OLD finding/);
    await H.hook('claude', I, 'Stop', { last_assistant_message: 'fixed OLD' });
    await reach(H, run.id, 'review', `codex:${R}`);
    r = await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r3' });
    // P2: a plain-text review now: the fix prompt must carry it, not the earlier structured one
    await H.hook('codex', R, 'Stop', { last_assistant_message: 'CHANGES REQUESTED\n1. NEW finding in b.js:3' });
    st = await reach(H, run.id, 'implement', `claude:${I}`);
    r = await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i3' });
    assert.match(ctxOf(r), /NEW finding in b\.js:3/); assert.doesNotMatch(ctxOf(r), /OLD finding/);
    await H.api(`/api/runs/${run.id}/stop`, {});
    // P2: planRounds 1 — approval on the only plan-review round must proceed to implement
    const P = 'rv-p', I2 = 'rv-i2', R2 = 'rv-r2';
    for (const [a, id] of [['claude', P], ['claude', I2], ['codex', R2]]) await H.hook(a, id, 'SessionStart', { source: 'startup' });
    const run2 = (await H.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: `claude:${P}`, implementer: `claude:${I2}`, reviewer: `codex:${R2}` }, params: { task: 'T2', planRounds: 1 } })).body;
    await H.hook('claude', P, 'UserPromptSubmit', { prompt: 'p1' });
    await H.hook('claude', P, 'Stop', { last_assistant_message: block(plan('One round')) });
    await reach(H, run2.id, 'plan-review', `codex:${R2}`);
    await H.hook('codex', R2, 'UserPromptSubmit', { prompt: 'q1' });
    await H.hook('codex', R2, 'Stop', { last_assistant_message: block(review('approve', 'plan', [])) });
    st = await reach(H, run2.id, 'implement', `claude:${I2}`);
    assert.equal(runOf(st, run2.id).status, 'running');
    // P2: after a manual advance back to plan-review, a response without JSON must not reuse the earlier approval
    assert.equal((await H.api(`/api/runs/${run2.id}/advance`, { stepId: 'plan-review' })).status, 200);
    await reach(H, run2.id, 'plan-review', `codex:${R2}`);
    await H.hook('codex', R2, 'UserPromptSubmit', { prompt: 'q2' });
    stop = await H.hook('codex', R2, 'Stop', { last_assistant_message: 'Looks fine to me, go ahead.' });
    const fix = await followUp(H, run2.id, 'codex', R2, stop, 'plan-review', 'q3');
    assert.match(fix, /no ```json block found/);
    assert.equal(runOf((await H.api('/api/state')).body, run2.id).step, 'plan-review');
  } finally { await H.stop(); }
});

test('review findings: the final JSON block decides; a shell block before it does not hide it', () => {
  const bad = extractJson('```json\n{"schema":"review.v1","verdict":"approve","summary":"earlier","items":[]}\n```\n\n```json\n{"verdict": "changes_requested", broken\n```');
  assert.ok(bad && bad.error, 'malformed final block is an error, not the earlier block');
  assert.match(bad.error, /final ```json block is not valid JSON/);
  const ok = extractJson('Run this:\n```sh\nnpm test\n```\nthen the review:\n```json\n{"ok": true}\n```');
  assert.equal(ok.value.ok, true);
  const tilde = extractJson('~~~json\n{"t": 1}\n~~~');
  assert.equal(tilde.value.t, 1);
  assert.equal(extractJson('```js\nconst x = 1;\n```'), null, 'a block tagged with another language is not an artifact');
  assert.equal(extractJson('```json\n{"ok": 1}\n``` (turn 1)').value.ok, 1, 'separated trailing text after the closing fence still closes it');
  assert.ok(extractJson('```json\n{"ok": 1}\n```json\n{"x": 2}')?.error, 'an attached info string never closes a block');
});

test('review round two: an unclosed final fence is an error; the repair step\'s plain verdict works; repair never spends a round twice, and a corrected rejection respects the round budget', async () => {
  // A1: unit
  const open1 = extractJson('```json\n{"verdict":"changes_requested"');
  assert.ok(open1?.error && /not closed/.test(open1.error), 'unterminated final block is an error');
  const open2 = extractJson('```json\n{"schema":"review.v1","verdict":"approve","summary":"earlier","items":[]}\n```\nthen\n```json\n{"verdict":"changes_requested"');
  assert.ok(open2?.error, 'an earlier closed block does not stand in for an unterminated final one');
  const H = await startHub();
  try {
    // A2 + A1 flow: invalid review → repair; a plain APPROVED from the repair step must finish
    const I = 'r2-i', R = 'r2-r';
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', maxRounds: 4 } })).body;
    await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i1' });
    await H.hook('claude', I, 'Stop', { last_assistant_message: 'increment one' });
    await reach(H, run.id, 'review', `codex:${R}`);
    await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r1' });
    let stop = await H.hook('codex', R, 'Stop', { last_assistant_message: 'APPROVED\n```json\n{"schema":"review.v1","verdict":"approve","summary":"unclosed"' });
    assert.match(await followUp(H, run.id, 'codex', R, stop, 'review', 'r2'), /not closed/, 'the unclosed block fails the check instead of vanishing');
    await H.hook('codex', R, 'Stop', { last_assistant_message: 'APPROVED — fine as is.' });
    let st = await finished(H, run.id, `claude:${I}`);
    assert.equal(runOf(st, run.id).outcome, 'approved', 'the repair step\'s plain verdict routes to finish');
    assert.equal(runOf(st, run.id).history.filter((h) => h.event === 'routed').at(-1).route.by, 'verdict');
    // A4: maxRounds 1 — invalid review, then a corrected changes_requested must not start a second cycle
    const I2 = 'r2-i2', R2 = 'r2-r2';
    await H.hook('claude', I2, 'SessionStart', { source: 'startup' }); await H.hook('codex', R2, 'SessionStart', { source: 'startup' });
    const run2 = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I2}`, reviewer: `codex:${R2}` }, params: { task: 'T2', maxRounds: 1 } })).body;
    await H.hook('claude', I2, 'UserPromptSubmit', { prompt: 'j1' });
    await H.hook('claude', I2, 'Stop', { last_assistant_message: 'one increment' });
    await reach(H, run2.id, 'review', `codex:${R2}`);
    await H.hook('codex', R2, 'UserPromptSubmit', { prompt: 'q1' });
    stop = await H.hook('codex', R2, 'Stop', { last_assistant_message: block(review('approve', 'code', [item('b1', 'blocker', { file: 'a.js', lines: [1] })])) });
    await followUp(H, run2.id, 'codex', R2, stop, 'review', 'q2');
    await H.hook('codex', R2, 'Stop', { last_assistant_message: block(review('changes_requested', 'code', [item('b1', 'major', { file: 'a.js', lines: [1] })])) });
    st = await finished(H, run2.id, `claude:${I2}`);
    const R2run = runOf(st, run2.id);
    assert.equal(R2run.step, 'exhausted'); assert.equal(R2run.outcome, 'failed', 'the corrected rejection cannot start a cycle the review budget no longer allows');
    assert.match(R2run.history.filter((h) => h.event === 'routed').at(-1).route.reason, /"review" visited 1/);
    // A3: three malformed plans in a row, then a valid one on the last repair attempt → plan-review, not stuck
    const P = 'r2-p', I3 = 'r2-i3', R3 = 'r2-r3';
    for (const [a, id] of [['claude', P], ['claude', I3], ['codex', R3]]) await H.hook(a, id, 'SessionStart', { source: 'startup' });
    const run3 = (await H.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: `claude:${P}`, implementer: `claude:${I3}`, reviewer: `codex:${R3}` }, params: { task: 'T3' } })).body;
    await H.hook('claude', P, 'UserPromptSubmit', { prompt: 'p1' });
    stop = await H.hook('claude', P, 'Stop', { last_assistant_message: 'prose plan one' });
    await followUp(H, run3.id, 'claude', P, stop, 'plan', 'p2');
    stop = await H.hook('claude', P, 'Stop', { last_assistant_message: 'prose plan two' });
    await followUp(H, run3.id, 'claude', P, stop, 'plan', 'p3');
    stop = await H.hook('claude', P, 'Stop', { last_assistant_message: 'prose plan three' });
    await followUp(H, run3.id, 'claude', P, stop, 'plan', 'p4');
    assert.equal(runOf((await H.api('/api/state')).body, run3.id).visits['plan'], 4);
    await H.hook('claude', P, 'Stop', { last_assistant_message: block(plan('Finally valid')) });
    st = await reach(H, run3.id, 'plan-review', `codex:${R3}`);
    assert.equal(runOf(st, run3.id).status, 'running');
  } finally { await H.stop(); }
});

test('plan-implement-review: the owner note on an approved plan review reaches the implementer', async () => {
  const H = await startHub();
  try {
    const P = 'pn-p', I = 'pn-i', R = 'pn-r';
    for (const [a, id] of [['claude', P], ['claude', I], ['codex', R]]) await H.hook(a, id, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: `claude:${P}`, implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'Add rate limiting', humanReview: 'plan-all' } })).body;
    await H.hook('claude', P, 'UserPromptSubmit', { prompt: 'p1' });
    await H.hook('claude', P, 'Stop', { last_assistant_message: block(plan('Rate limit')) });
    await reach(H, run.id, 'plan-review', `codex:${R}`);
    await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r1' });
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('approve', 'plan', [])) });
    const paused = await H.until((s) => runOf(s, run.id)?.status === 'paused');
    assert.equal(runOf(paused, run.id).gate.step, 'plan-review');
    const ok = await H.api(`/api/runs/${run.id}/gate`, { action: 'approve', note: 'Only the plugin build is needed; do not run the full build.' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.step, 'implement');
    await reach(H, run.id, 'implement', `claude:${I}`);
    const ctx = ctxOf(await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i1' }));
    assert.match(ctx, /Note from the owner:\n---\nOnly the plugin build is needed; do not run the full build\.\n---/);
    assert.equal(ctx.split('Only the plugin build is needed').length, 2, 'the note appears once');
  } finally { await H.stop(); }
});
