import { startCodeHub as startHub } from '../code-fixture.mjs';
// Step executions and artifact revisions (docs/api.md: Artifact revision, Step execution): publishing and reading
// immutable revisions, completing a step through the API exactly once, a late Stop after an API completion, a hub
// restart in the middle of a completion's effects, owner amendments as revisions, the legacy import and role swaps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sleep } from '../helpers.mjs';
import { canonical, sha256, summaryOf, legacyRevisionId, ARTIFACT_MAX_BYTES } from '../../server/flows/artifacts.mjs';

const block = (o, prose = 'Here it is.') => `${prose}\n\`\`\`json\n${JSON.stringify(o, null, 1)}\n\`\`\``;
const plan = (title, n = 2) => ({ schema: 'plan.v1', title, goal: 'Make the thing work end to end.', assumptions: ['tests exist'], steps: Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}`, title: `Step ${i + 1} ${title}`, files: [{ path: `src/f${i + 1}.js`, change: 'edit it' }], details: 'do the thing', verify: 'npm test', dependsOn: i ? [`s${i}`] : [] })), verification: ['npm test'], risks: [{ risk: 'none', mitigation: 'n/a' }], openQuestions: [] });
const review = (verdict, subject, items) => ({ schema: 'review.v1', subject, verdict, summary: 'Summary of this review.', items, notes: null });
const item = (id, severity, extra = {}) => ({ id, severity, kind: 'scope', file: null, lines: null, step: null, title: `Finding ${id}`, detail: 'Something to change here.', suggestion: 'Change it.', ...extra });

const runOf = (st, id) => st.runs.find((x) => x.id === id);
const pending = (st, sid) => (st.sessions.find((x) => x.id === sid)?.pendingCount || 0) >= 1;
const ctxOf = (r) => r.body?.hookSpecificOutput?.additionalContext || '';
const reach = async (H, runId, step, sid) => { const st = await H.until((s) => runOf(s, runId)?.step === step && pending(s, sid)); assert.equal(runOf(st, runId)?.step, step, `reached ${step}`); assert.ok(pending(st, sid), `${sid} has the ${step} prompt`); return st; };
const context = async (H, runId, role) => { const r = await H.api(`/api/runs/${runId}/context?role=${role}`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const publish = (H, body) => H.api('/api/artifacts', body);
const complete = (H, runId, xid, body) => H.api(`/api/runs/${runId}/executions/${xid}/complete`, body);
const execution = async (H, runId, xid) => (await H.api(`/api/runs/${runId}/executions/${xid}`)).body;
/** Wait for the execution's effects to settle (done, dropped or failed). */
const effectsDone = async (H, runId, xid, ms = 10000) => { const t0 = Date.now(); let x; while (Date.now() - t0 < ms) { x = await execution(H, runId, xid); if (['done', 'dropped', 'failed'].includes(x.effects?.state)) return x; await sleep(60); } return x; };

test('artifact service: canonical hashes, summaries and deterministic legacy ids', () => {
  assert.equal(canonical({ b: 1, a: [{ d: 2, c: null }], u: undefined }), '{"a":[{"c":null,"d":2}],"b":1}');
  assert.equal(sha256(canonical({ a: 1, b: 2 })), sha256(canonical({ b: 2, a: 1 })), 'key order does not change the hash');
  assert.equal(summaryOf('review', review('changes_requested', 'code', [item('r1', 'major'), item('r2', 'nit')])), 'changes_requested with 2 item(s)');
  assert.equal(summaryOf('plan', plan('P', 3)), '3 step(s): P');
  const entry = { kind: 'plan', step: 'plan', round: 1, ts: 1700000000000 };
  assert.equal(legacyRevisionId('r1', entry, plan('P')), legacyRevisionId('r1', entry, plan('P')));
  assert.notEqual(legacyRevisionId('r1', entry, plan('P')), legacyRevisionId('r1', entry, plan('P'), 'original'));
  assert.notEqual(legacyRevisionId('r1', entry, plan('P')), legacyRevisionId('r2', entry, plan('P')));
  assert.match(legacyRevisionId('r1', entry, plan('P')), /^aL[0-9a-f]{14}$/);
});

test('artifact API: validation, size, idempotency and exact reads; completion through the API is accepted once and routes the run', async () => {
  const H = await startHub();
  try {
    const P = 'xa-p', I = 'xa-i', R = 'xa-r';
    for (const [a, id] of [['claude', P], ['claude', I], ['codex', R]]) await H.hook(a, id, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: `claude:${P}`, implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'Add rate limiting', planRounds: 3, maxRounds: 2 } })).body;
    assert.equal(run.step, 'plan');
    assert.equal(run.execution?.state, 'open'); assert.equal(run.execution.role, 'planner'); assert.equal(run.execution.step, 'plan');
    const c0 = await context(H, run.id, 'planner');
    assert.equal(c0.execution.id, run.execution.id); assert.deepEqual(c0.execution.expects, [{ schema: 'plan.v1', strict: true }]);
    assert.deepEqual(c0.inputs, { plan: null, design: null, review: null });
    assert.equal((await H.api(`/api/runs/${run.id}/context?role=nobody`)).status, 400);
    const xid = c0.execution.id;
    const base = { runId: run.id, executionId: xid, role: 'planner' };
    // {{execution.id}} is available to prompts
    let r = await H.hook('claude', P, 'UserPromptSubmit', { prompt: 'p1' });
    assert.match(ctxOf(r), /plan\.v1/);
    // validation: unknown schema, field errors, size, wrong role, unknown execution
    r = await publish(H, { ...base, schema: 'nope.v1', content: plan('x') });
    assert.equal(r.status, 400); assert.equal(r.body.code, 'unknown_schema');
    r = await publish(H, { ...base, schema: 'plan.v1', content: { schema: 'plan.v1', title: 'x' } });
    assert.equal(r.status, 400); assert.equal(r.body.code, 'invalid'); assert.ok(r.body.problems.some((e) => e.path === '$.steps'), JSON.stringify(r.body));
    r = await publish(H, { ...base, schema: 'plan.v1', content: { ...plan('huge'), goal: 'g'.repeat(ARTIFACT_MAX_BYTES + 10) } });
    assert.equal(r.status, 413); assert.equal(r.body.code, 'too_large'); assert.ok(r.body.bytes > ARTIFACT_MAX_BYTES);
    r = await publish(H, { ...base, role: 'reviewer', schema: 'plan.v1', content: plan('x') });
    assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_role');
    r = await publish(H, { ...base, executionId: 'xnope', schema: 'plan.v1', content: plan('x') });
    assert.equal(r.status, 404);
    // a valid plan, Unicode intact, idempotent by key
    const content = plan('Rate limit — ünïcödé 🚀', 3);
    r = await publish(H, { ...base, schema: 'plan.v1', content, idempotencyKey: 'k1' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const art = r.body.artifact;
    assert.match(art.id, /^a[0-9a-f]{12}$/); assert.equal(art.kind, 'plan'); assert.equal(art.schema, 'plan.v1'); assert.equal(art.executionId, xid); assert.equal(art.step, 'plan'); assert.equal(art.role, 'planner'); assert.equal(art.source, 'api');
    assert.equal(art.hash, sha256(canonical(content))); assert.equal(art.bytes, Buffer.byteLength(canonical(content))); assert.equal(art.summary, '3 step(s): Rate limit — ünïcödé 🚀');
    r = await publish(H, { ...base, schema: 'plan.v1', content: { ...content, steps: [...content.steps].reverse().reverse(), assumptions: ['tests exist'] }, idempotencyKey: 'k1' });
    assert.equal(r.status, 201); assert.equal(r.body.artifact.id, art.id, 'the same key and content returns the stored revision');
    r = await publish(H, { ...base, schema: 'plan.v1', content: plan('Other'), idempotencyKey: 'k1' });
    assert.equal(r.status, 409); assert.equal(r.body.code, 'key_reused'); assert.equal(r.body.artifact.id, art.id);
    // exact reads and paging
    r = await H.api(`/api/artifacts/${art.id}`);
    assert.equal(r.status, 200); assert.deepEqual(r.body.content, content); assert.equal(r.body.hash, art.hash);
    assert.equal((await H.api(`/api/artifacts/${art.id}?content=0`)).body.content, undefined);
    assert.equal((await H.api('/api/artifacts/anope')).status, 404);
    r = await H.api(`/api/artifacts/${art.id}/findings?limit=2`);
    assert.equal(r.status, 200); assert.equal(r.body.total, 3); assert.deepEqual(r.body.items.map((x) => x.id), ['s1', 's2']); assert.equal(r.body.hasMore, true); assert.equal(r.body.next, 's2'); assert.equal(r.body.artifact.hash, art.hash);
    r = await H.api(`/api/artifacts/${art.id}/findings?limit=2&after=s2`);
    assert.deepEqual(r.body.items.map((x) => x.id), ['s3']); assert.equal(r.body.hasMore, false); assert.equal(r.body.next, null);
    assert.equal((await H.api(`/api/artifacts/${art.id}/findings?after=zz`)).status, 400);
    r = await H.api(`/api/artifacts/${art.id}/findings/s2`);
    assert.equal(r.status, 200); assert.equal(r.body.item.title, 'Step 2 Rate limit — ünïcödé 🚀');
    assert.equal((await H.api(`/api/artifacts/${art.id}/findings/s9`)).status, 404);
    assert.deepEqual((await H.api(`/api/runs/${run.id}/artifacts`)).body.items.map((x) => x.id), [art.id]);
    const dl = await fetch(`${H.base}/api/artifacts/${art.id}?download=1`);
    assert.match(dl.headers.get('content-disposition') || '', /attachment/); assert.deepEqual(JSON.parse(await dl.text()), content);
    // completion: validated, idempotent, acknowledged before its effects
    r = await complete(H, run.id, xid, { role: 'planner', artifactId: art.id });
    assert.equal(r.status, 400); assert.equal(r.body.code, 'request_id');
    r = await complete(H, run.id, xid, { requestId: 'c1', role: 'reviewer', artifactId: art.id });
    assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_role');
    r = await complete(H, run.id, xid, { requestId: 'c1', role: 'planner', artifactId: 'anope' });
    assert.equal(r.status, 404); assert.equal(r.body.code, 'unknown_artifact');
    r = await complete(H, run.id, xid, { requestId: 'c1', role: 'planner', artifactId: art.id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const receipt = r.body.receipt;
    assert.equal(receipt.executionId, xid); assert.equal(receipt.state, 'completed'); assert.equal(receipt.completion.by, 'api'); assert.equal(receipt.completion.artifactId, art.id); assert.equal(receipt.completion.requestId, 'c1');
    r = await complete(H, run.id, xid, { requestId: 'c1', role: 'planner', artifactId: art.id });
    assert.equal(r.status, 200); assert.equal(r.body.repeated, true); assert.equal(r.body.receipt.completion.at, receipt.completion.at, 'the same request returns the same receipt');
    r = await complete(H, run.id, xid, { requestId: 'c2', role: 'planner', artifactId: art.id });
    assert.equal(r.status, 409); assert.equal(r.body.code, 'already_completed'); assert.equal(r.body.receipt.completion.requestId, 'c1');
    // the effects: the schema check judged the stored revision, the run moved to the reviewer with the rendered plan
    let st = await reach(H, run.id, 'plan-review', `codex:${R}`);
    let R0 = runOf(st, run.id);
    assert.equal(R0.artifacts.plan.revisionId, art.id); assert.equal(R0.artifacts.plan.hash, art.hash); assert.equal(R0.artifacts.plan.executionId, xid);
    const msg = R0.history.find((h) => h.event === 'message' && h.step === 'plan');
    assert.equal(msg.via, 'api'); assert.equal(msg.artifact, art.id); assert.equal(msg.execution, xid); assert.match(msg.message, /Completed "Plan" with plan a/);
    const round = R0.history.find((h) => h.event === 'checks' && h.step === 'plan');
    const schemaCheck = round.checks.find(c => c.type === 'schema');
    assert.equal(round.execution, xid); assert.equal(schemaCheck.pass, true); assert.equal(schemaCheck.artifact, art.id); assert.match(schemaCheck.detail, /artifact a/);
    assert.equal(R0.history.find((h) => h.event === 'artifact' && h.step === 'plan').artifact, art.id);
    const x1 = await execution(H, run.id, xid);
    assert.equal(x1.state, 'completed'); assert.equal(x1.effects.state, 'done'); assert.equal(x1.effects.route.to, 'plan-review'); assert.equal(x1.effects.outcome, 'routed'); assert.equal(x1.kind, 'visit'); assert.equal(x1.round, 1);
    assert.equal(R0.execution.step, 'plan-review'); assert.equal(R0.execution.role, 'reviewer'); assert.equal(R0.execution.state, 'open');
    r = await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r1' });
    assert.match(ctxOf(r), /Step 1 Rate limit — ünïcödé 🚀/, 'the reviewer is prompted with the stored plan');
    // nothing more can be published or completed for the finished execution
    r = await publish(H, { ...base, schema: 'plan.v1', content: plan('late') });
    assert.equal(r.status, 409); assert.equal(r.body.code, 'stale_execution'); assert.equal(r.body.current, R0.execution.id);
    const list = (await H.api(`/api/runs/${run.id}/executions`)).body.items;
    assert.deepEqual(list.map((x) => [x.step, x.role, x.state]), [['plan', 'planner', 'completed'], ['plan-review', 'reviewer', 'open']]);
    // the reviewer: a published review of the wrong schema cannot complete the step; a valid one routes by its verdict
    const rx = R0.execution.id;
    r = await publish(H, { runId: run.id, executionId: rx, role: 'reviewer', schema: 'plan.v1', content: plan('not a review') });
    assert.equal(r.status, 201);
    r = await complete(H, run.id, rx, { requestId: 'c3', role: 'reviewer', artifactId: r.body.artifact.id });
    assert.equal(r.status, 400); assert.equal(r.body.code, 'schema_mismatch');
    r = await publish(H, { runId: run.id, executionId: rx, role: 'reviewer', schema: 'review.v1', content: review('changes_requested', 'plan', [item('r1', 'major', { step: 's2' })]) });
    assert.equal(r.status, 201); const rev = r.body.artifact;
    r = await complete(H, run.id, rx, { requestId: 'c4', role: 'reviewer', artifactId: rev.id, summary: 'One step is missing its verification.' });
    assert.equal(r.status, 200);
    st = await reach(H, run.id, 'plan', `claude:${P}`);
    R0 = runOf(st, run.id);
    assert.equal(R0.history.filter((h) => h.event === 'routed').at(-1).route.by, 'field');
    assert.equal(R0.artifacts.reviews.at(-1).revisionId, rev.id);
    const c1 = await context(H, run.id, 'planner');
    assert.equal(c1.execution.step, 'plan'); assert.equal(c1.inputs.plan.id, art.id); assert.equal(c1.inputs.review.id, rev.id); assert.equal(c1.inputs.review.summary, 'changes_requested with 1 item(s)');
    r = await H.hook('claude', P, 'UserPromptSubmit', { prompt: 'p2' });
    assert.match(ctxOf(r), /plan step s2 — Finding r1/);
    await H.api(`/api/runs/${run.id}/stop`, {});
    const after = (await H.api(`/api/runs/${run.id}/executions`)).body.items.at(-1);
    assert.equal(after.step, 'plan'); assert.equal(after.state, 'cancelled'); assert.match(after.note, /stopped by user/);
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.execution.state, 'cancelled');
  } finally { await H.stop(); }
});

test('a completion without an artifact fails a strict schema check into the format step; a message-path artifact keeps its archived message as provenance', async () => {
  const H = await startHub();
  try {
    const P = 'xb-p', I = 'xb-i', R = 'xb-r';
    for (const [a, id] of [['claude', P], ['claude', I], ['codex', R]]) await H.hook(a, id, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: `claude:${P}`, implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T' } })).body;
    await H.hook('claude', P, 'UserPromptSubmit', { prompt: 'p1' });
    let r = await complete(H, run.id, run.execution.id, { requestId: 'q1', role: 'planner' });
    assert.equal(r.status, 400); assert.equal(r.body.code, 'empty');
    r = await complete(H, run.id, run.execution.id, { requestId: 'q1', role: 'planner', summary: 'Planned it in my head.' });
    assert.equal(r.status, 200);
    let st = await reach(H, run.id, 'plan', `claude:${P}`);
    let R0 = runOf(st, run.id);
    const round = R0.history.find((h) => h.event === 'checks' && h.step === 'plan');
    const schemaCheck = round.checks.find(c => c.type === 'schema');
    assert.equal(schemaCheck.pass, false); assert.match(schemaCheck.detail, /no ```json block found/);
    assert.equal(R0.execution.step, 'plan'); assert.equal(R0.execution.kind, 'repair');
    // the same session's late Stop for the turn it completed through the API is not the format step's answer
    r = await H.hook('claude', P, 'Stop', { last_assistant_message: 'I finished planning (prose only).' });
    assert.equal(r.body.decision, 'block', 'the queued format prompt is handed over at this Stop');
    await sleep(300);
    R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.step, 'plan'); assert.equal(R0.execution.state, 'open', 'the late Stop did not complete the repair visit');
    // the repair answer by message: its artifact becomes a revision whose provenance is the archived message
    await H.hook('claude', P, 'UserPromptSubmit', { prompt: 'p2' });
    await H.hook('claude', P, 'Stop', { last_assistant_message: block(plan('By message')) });
    st = await reach(H, run.id, 'plan-review', `codex:${R}`);
    R0 = runOf(st, run.id);
    const entry = R0.artifacts.plan;
    assert.ok(entry.revisionId, 'the message-path plan has a revision');
    const rev = (await H.api(`/api/artifacts/${entry.revisionId}`)).body;
    assert.equal(rev.source, 'message'); assert.equal(rev.step, 'plan'); assert.equal(rev.role, 'planner'); assert.deepEqual(rev.content, plan('By message'));
    const archived = (await H.api(`/api/runs/${run.id}/messages?limit=100`)).body.items.find((m) => m.id === rev.messageId);
    assert.ok(archived, 'messageId names an archived message'); assert.equal(archived.kind, 'assistant'); assert.match(archived.text, /By message/);
    const x = (await H.api(`/api/runs/${run.id}/executions`)).body.items.find((e) => e.id === rev.executionId);
    assert.equal(rev.executionId, x.id); assert.equal(x.completion.by, 'message'); assert.equal(x.completion.messageId, rev.messageId); assert.equal(x.effects.state, 'done');
    assert.equal(R0.history.find((h) => h.event === 'checks' && h.execution === rev.executionId).checks.find(c => c.type === 'schema').artifact, rev.id);
  } finally { await H.stop(); }
});

test('late Stop: the provider turn that completed an execution through the API never answers the next step, even out of order', async () => {
  const H = await startHub();
  try {
    const flow = { id: 'late-stop', name: 'Late stop', roles: { a: { label: 'A' }, b: { label: 'B' } }, params: {}, checks: {},
      steps: [{ id: 's1', role: 'a', prompt: 'step one', next: 's2' }, { id: 's2', role: 'a', next: 'end' }, { id: 'end', role: 'b', prompt: 'the end', terminal: true }] };
    assert.equal((await H.api('/api/flows/late-stop', flow, 'PUT')).status, 200);
    // Codex hooks carry a turn id: a Stop of the completed turn arriving after the next prompt is still that turn's.
    const A = 'ls-a', B = 'ls-b';
    await H.hook('codex', A, 'SessionStart', { source: 'startup' }); await H.hook('claude', B, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'late-stop', bindings: { a: `codex:${A}`, b: `claude:${B}` } })).body;
    await H.hook('codex', A, 'UserPromptSubmit', { prompt: 'step one', turn_id: 't1' });
    let r = await complete(H, run.id, run.execution.id, { requestId: 'l1', role: 'a', summary: 'did step one' });
    assert.equal(r.status, 200);
    let st = await H.until((s) => runOf(s, run.id)?.step === 's2');
    const x2 = runOf(st, run.id).execution;
    assert.equal(x2.step, 's2'); assert.equal(x2.state, 'open');
    await H.hook('codex', A, 'UserPromptSubmit', { prompt: 'something else', turn_id: 't2' });
    r = await H.hook('codex', A, 'Stop', { last_assistant_message: 'done with step one', turn_id: 't1' });
    assert.deepEqual(r.body, {});
    await sleep(300);
    let R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.step, 's2'); assert.equal(R0.execution.id, x2.id); assert.equal(R0.execution.state, 'open', 'the late Stop of turn t1 is not the answer to s2');
    assert.ok(!R0.history.some((h) => h.event === 'message' && h.step === 's2'));
    r = await H.hook('codex', A, 'Stop', { last_assistant_message: 'and now step two', turn_id: 't2' });
    st = await H.until((s) => runOf(s, run.id)?.status === 'done');
    R0 = runOf(st, run.id);
    assert.equal(R0.status, 'done');
    assert.equal(R0.history.find((h) => h.event === 'message' && h.step === 's2').message, 'and now step two');
    // Claude hooks carry no turn id: the turn counter tells the completed turn's Stop apart from the next turn's.
    const A2 = 'ls-a2', B2 = 'ls-b2';
    await H.hook('claude', A2, 'SessionStart', { source: 'startup' }); await H.hook('claude', B2, 'SessionStart', { source: 'startup' });
    const run2 = (await H.api('/api/runs', { flowId: 'late-stop', bindings: { a: `claude:${A2}`, b: `claude:${B2}` } })).body;
    await H.hook('claude', A2, 'UserPromptSubmit', { prompt: 'step one' });
    assert.equal((await complete(H, run2.id, run2.execution.id, { requestId: 'l2', role: 'a', summary: 'did it' })).status, 200);
    await H.until((s) => runOf(s, run2.id)?.step === 's2');
    await H.hook('claude', A2, 'Stop', { last_assistant_message: 'late stop of turn one' });
    await sleep(300);
    R0 = (await H.api(`/api/runs/${run2.id}`)).body;
    assert.equal(R0.step, 's2'); assert.equal(R0.execution.state, 'open');
    await H.hook('claude', A2, 'UserPromptSubmit', { prompt: 'turn two' });
    await H.hook('claude', A2, 'Stop', { last_assistant_message: 'step two by message' });
    st = await H.until((s) => runOf(s, run2.id)?.status === 'done');
    assert.equal(runOf(st, run2.id).status, 'done');
  } finally { await H.stop(); }
});

test('restart during the effects of a completion: the running command check is recorded as interrupted and the turn is routed exactly once', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-exec-restart-'));
  let H = await startHub({ home });
  const flow = { id: 'slow-check', name: 'Slow check', roles: { a: { label: 'A' }, b: { label: 'B' } }, params: {},
    checks: { slow: { type: 'shell', label: 'Slow', command: 'test -f checked || sleep 15', cwd: '{{roles.a.cwd}}', timeoutSec: 60 }, said: { type: 'regex', label: 'Said done', pattern: 'done' } },
    steps: [{ id: 's1', role: 'a', prompt: 'work', checks: ['slow', 'said'], route: { checks: { any_fail: 'bad' }, default: 's2' } }, { id: 's2', role: 'b', prompt: 'next: {{message}}\n{{checks}}', terminal: true }, { id: 'bad', role: 'a', terminal: true, outcome: 'failed' }] };
  let run;
  try {
    assert.equal((await H.api('/api/flows/slow-check', flow, 'PUT')).status, 200);
    await H.hook('claude', 'rs-a', 'SessionStart', { source: 'startup' }); await H.hook('codex', 'rs-b', 'SessionStart', { source: 'startup' });
    run = (await H.api('/api/runs', { flowId: 'slow-check', bindings: { a: 'claude:rs-a', b: 'codex:rs-b' } })).body;
    await H.hook('claude', 'rs-a', 'UserPromptSubmit', { prompt: 'work' });
    const r = await complete(H, run.id, run.execution.id, { requestId: 'rs1', role: 'a', summary: 'all done' });
    assert.equal(r.status, 200); assert.equal(r.body.receipt.effects.state, 'pending', 'acknowledged before the checks ran');
    const t0 = Date.now(); let x;
    while (Date.now() - t0 < 5000) { x = await execution(H, run.id, run.execution.id); if (x.effects?.checksStartedAt) break; await sleep(50); }
    assert.ok(x.effects?.checksStartedAt, 'the check round started'); assert.equal(x.effects.state, 'pending');
  } finally { await H.stop(); }
  H = await startHub({ home });
  try {
    const st = await H.until((s) => runOf(s, run.id)?.gate?.kind === 'check-interrupted', 5000);
    const R0 = runOf(st, run.id);
    assert.equal(R0.step, 's1'); assert.equal(R0.status, 'paused'); assert.equal(R0.checkActivity, null);
    assert.equal(R0.history.filter((h) => h.event === 'message' && h.step === 's1').length, 1);
    const rounds = R0.history.filter((h) => h.event === 'checks' && h.step === 's1');
    assert.equal(rounds.length, 1);
    const slow = rounds[0].checks.find((c) => c.id === 'slow');
    assert.equal(slow.pass, null); assert.equal(slow.interrupted, true); assert.ok(!slow.skipped);
    assert.equal(R0.checkState.items[slow.key].last.verdict, 'unknown');
    assert.equal(st.alerts.some(a => a.check?.attempt === slow.attempt && /failed/.test(a.title)), false);
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'continue' })).status, 409);
    fs.writeFileSync(path.join(H.repo, 'checked'), 'pass');
    // A partial retry must preserve the earlier regex result as well as replacing the interrupted command.
    assert.equal((await H.api(`/api/runs/${run.id}/retry-checks`, { step: 's1', checkId: 'slow' })).status, 200);
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'continue' })).status, 200);
    const final = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(final.step, 's2'); assert.equal(final.status, 'done');
    const x1 = (await H.api(`/api/runs/${run.id}/executions`)).body.items.find((e) => e.step === 's1');
    assert.equal(x1.effects.state, 'done');
    const prompt = (await H.api('/api/sessions/codex:rs-b')).body.outbox.at(-1);
    assert.match(prompt.text, /Said done: PASS/, 'partial command retry preserves the earlier message check in the next instruction');
    assert.match(prompt.text, /next: all done/, 'the next step was entered once with the completion summary');
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('owner amendments are revisions with the original kept and every item decision; legacy artifacts import once under deterministic ids', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-exec-legacy-'));
  let H = await startHub({ home });
  let run, orig, edited;
  try {
    const I = 'xo-i', R = 'xo-r';
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', maxRounds: 4, humanReview: 'all' } })).body;
    await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i1' });
    await H.hook('claude', I, 'Stop', { last_assistant_message: 'first increment' });
    await reach(H, run.id, 'review', `codex:${R}`);
    await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r1' });
    await H.hook('codex', R, 'Stop', { last_assistant_message: block(review('changes_requested', 'code', [item('r1', 'major', { file: 'src/a.js', lines: [5] }), item('r2', 'minor')])) });
    let st = await H.until((s) => runOf(s, run.id)?.status === 'paused');
    let R0 = runOf(st, run.id);
    const reviewX = (await H.api(`/api/runs/${run.id}/executions`)).body.items.find((e) => e.step === 'review');
    assert.equal(R0.gate.executionId, reviewX.id); assert.equal(reviewX.effects.outcome, 'review-gate');
    orig = R0.artifacts.reviews.at(-1).revisionId; assert.ok(orig); assert.equal(R0.gate.artifactId, orig);
    const amended = { ...R0.gate.review, items: [{ ...R0.gate.review.items[0], severity: 'blocker', title: 'Null check missing in parse()' }, { ...R0.gate.review.items[1], dropped: true }] };
    const ok = await H.api(`/api/runs/${run.id}/gate`, { action: 'pass', review: amended, note: 'r2 can wait', since: R0.gate.since });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const last = ok.body.artifacts.reviews.at(-1);
    edited = last.revisionId;
    assert.ok(edited && edited !== orig, 'the owner\'s version is a new revision'); assert.equal(last.originalRevisionId, orig); assert.equal(last.editedBy, 'owner');
    const o = (await H.api(`/api/artifacts/${orig}`)).body; const e = (await H.api(`/api/artifacts/${edited}`)).body;
    assert.equal(o.content.items.length, 2); assert.equal(o.content.items[0].severity, 'major'); assert.equal(o.source, 'message'); assert.equal(o.parentId, null);
    assert.equal(e.source, 'owner'); assert.equal(e.parentId, orig); assert.equal(e.executionId, reviewX.id); assert.equal(e.content.items.length, 1); assert.equal(e.content.items[0].severity, 'blocker'); assert.match(e.content.notes, /Owner note: r2 can wait/);
    assert.deepEqual(e.audit.items, { r1: 'changed', r2: 'dropped' }); assert.deepEqual(e.audit.edits, { removed: 1, added: 0, changed: 1 }); assert.equal(e.audit.action, 'pass'); assert.equal(e.audit.note, 'r2 can wait');
    assert.equal(ok.body.history.find((h) => h.event === 'resumed').artifact, edited);
    assert.deepEqual((await H.api(`/api/runs/${run.id}/artifacts`)).body.items.map((x) => x.id), [orig, edited]);
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); }
  // A hub from before revisions existed: the run's stored artifacts have no revision ids and there are no rows.
  const db = new DatabaseSync(path.join(home, 'hub', 'state.db'));
  db.exec('DELETE FROM artifact_revisions');
  const row = db.prepare('SELECT data FROM runs WHERE id = ?').get(run.id);
  const data = JSON.parse(row.data);
  for (const e of [data.artifacts.plan, data.artifacts.design, ...data.artifacts.reviews]) if (e) for (const k of ['revisionId', 'originalRevisionId', 'hash', 'bytes', 'executionId']) delete e[k];
  db.prepare('UPDATE runs SET data = ? WHERE id = ?').run(JSON.stringify(data), run.id);
  db.close();
  const ids = [];
  for (let i = 0; i < 2; i += 1) {
    H = await startHub({ home });
    try {
      const R1 = (await H.api(`/api/runs/${run.id}`)).body;
      const last = R1.artifacts.reviews.at(-1);
      assert.match(last.revisionId, /^aL/); assert.match(last.originalRevisionId, /^aL/);
      ids.push([last.originalRevisionId, last.revisionId]);
      const o = (await H.api(`/api/artifacts/${last.originalRevisionId}`)).body; const e = (await H.api(`/api/artifacts/${last.revisionId}`)).body;
      assert.equal(o.source, 'legacy'); assert.equal(o.executionId, null); assert.equal(o.audit.provenance.execution, 'unknown'); assert.equal(o.audit.provenance.step, 'review'); assert.equal(o.content.items.length, 2);
      assert.equal(e.parentId, o.id); assert.equal(e.audit.by, 'owner'); assert.deepEqual(e.audit.edits, { removed: 1, added: 0, changed: 1 }); assert.equal(e.content.items.length, 1);
      assert.equal((await H.api(`/api/runs/${run.id}/artifacts`)).body.items.length, 2, 'imported once');
    } finally { await H.stop(); }
  }
  assert.deepEqual(ids[0], ids[1], 'the same ids on every start');
  fs.rmSync(home, { recursive: true, force: true });
});

test('a role swap reassigns the open execution: the old execution and the old session cannot complete it, the new session can', async () => {
  const H = await startHub();
  try {
    const I = 'xs-i', R = 'xs-r';
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T' } })).body;
    const x1 = run.execution.id;
    assert.equal(run.execution.sessionId, `claude:${I}`);
    let r = await H.api(`/api/runs/${run.id}/swap`, { a: 'implementer', b: 'reviewer' });
    assert.equal(r.status, 200);
    const x2 = r.body.execution;
    assert.notEqual(x2.id, x1); assert.equal(x2.kind, 'reassigned'); assert.equal(x2.parentId, x1); assert.equal(x2.role, 'implementer'); assert.equal(x2.sessionId, `codex:${R}`); assert.equal(x2.state, 'open');
    assert.equal((await execution(H, run.id, x1)).state, 'reassigned');
    r = await complete(H, run.id, x1, { requestId: 's1', role: 'implementer', summary: 'from the old execution' });
    assert.equal(r.status, 409); assert.equal(r.body.code, 'stale_execution'); assert.equal(r.body.current, x2.id);
    r = await complete(H, run.id, x2.id, { requestId: 's2', role: 'implementer', sessionId: `claude:${I}`, summary: 'from the old session' });
    assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_session');
    r = await complete(H, run.id, x2.id, { requestId: 's3', role: 'implementer', summary: 'implemented by the new holder' });
    assert.equal(r.status, 200);
    const st = await reach(H, run.id, 'review', `claude:${I}`);
    const R0 = runOf(st, run.id);
    assert.equal(R0.execution.role, 'reviewer'); assert.equal(R0.execution.sessionId, `claude:${I}`);
    assert.equal((await execution(H, run.id, x2.id)).completion.sessionId, `codex:${R}`);
    // advancing by hand cancels the open execution; the new step gets its own
    r = await H.api(`/api/runs/${run.id}/advance`, { stepId: 'implement' });
    assert.equal(r.status, 200); assert.equal(r.body.execution.step, 'implement'); assert.equal(r.body.execution.state, 'open');
    assert.equal((await execution(H, run.id, R0.execution.id)).state, 'cancelled');
    assert.match((await execution(H, run.id, R0.execution.id)).note, /advanced by user/);
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); }
});

// ---- findings from the review of PR #15
/** Kill the hub without a flush, like a crash; the database has only what was committed. */
const killHard = (H) => new Promise((resolve) => { if (H.child.exitCode !== null) return resolve(); H.child.once('exit', resolve); H.child.kill('SIGKILL'); });
const HANDOFF = { id: 'handoff', name: 'Handoff', roles: { a: { label: 'A' }, b: { label: 'B' } }, params: {}, checks: {},
  steps: [{ id: 's1', role: 'a', prompt: 'step one', next: 's2' }, { id: 's2', role: 'b', prompt: 'next: {{message}}', next: 'end' }, { id: 'end', role: 'a', prompt: 'the end', terminal: true }] };

test('a completion whose write fails is not published: the execution stays open and the repeated request completes it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-exec-lock-'));
  const H = await startHub({ home });
  try {
    assert.equal((await H.api('/api/flows/handoff', HANDOFF, 'PUT')).status, 200);
    await H.hook('claude', 'lk-a', 'SessionStart', { source: 'startup' }); await H.hook('codex', 'lk-b', 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'handoff', bindings: { a: 'claude:lk-a', b: 'codex:lk-b' } })).body;
    const xid = run.execution.id;
    await H.hook('claude', 'lk-a', 'UserPromptSubmit', { prompt: 'step one' });
    // Another connection holds the write lock: the hub's transaction cannot commit (busy timeout 5 s).
    const lock = new DatabaseSync(path.join(home, 'hub', 'state.db'));
    lock.exec('BEGIN IMMEDIATE');
    let r;
    try { r = await complete(H, run.id, xid, { requestId: 'w1', role: 'a', summary: 'did step one' }); }
    finally { lock.exec('ROLLBACK'); lock.close(); }
    assert.equal(r.status, 503, JSON.stringify(r.body)); assert.equal(r.body.code, 'not_recorded');
    const x = await execution(H, run.id, xid);
    assert.equal(x.state, 'open'); assert.equal(x.completion, null); assert.equal(x.effects?.state, undefined);
    let R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.step, 's1'); assert.equal(R0.execution.state, 'open'); assert.ok(!R0.history.some((h) => h.event === 'message'), 'nothing of the failed completion is published');
    assert.equal(R0.apiTurns, undefined, 'no turn marker from a completion that was not recorded');
    // the lock is gone: the same request completes it, and its effects run
    r = await complete(H, run.id, xid, { requestId: 'w1', role: 'a', summary: 'did step one' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.repeated, undefined); assert.equal(r.body.receipt.completion.requestId, 'w1');
    const st = await reach(H, run.id, 's2', 'codex:lk-b');
    R0 = runOf(st, run.id);
    assert.equal(R0.history.filter((h) => h.event === 'message' && h.step === 's1').length, 1);
    assert.equal((await execution(H, run.id, xid)).effects.state, 'done');
    // and this session's own Stop for that turn is still told apart from an answer
    const stop = await H.hook('claude', 'lk-a', 'Stop', { last_assistant_message: 'done talking' });
    assert.deepEqual(stop.body, {});
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.step, 's2');
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('a hub killed right after the next step was entered restarts with its prompt still queued for the recipient', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-exec-kill-'));
  let H = await startHub({ home });
  let run;
  try {
    assert.equal((await H.api('/api/flows/handoff', HANDOFF, 'PUT')).status, 200);
    await H.hook('claude', 'kq-a', 'SessionStart', { source: 'startup' }); await H.hook('codex', 'kq-b', 'SessionStart', { source: 'startup' });
    run = (await H.api('/api/runs', { flowId: 'handoff', bindings: { a: 'claude:kq-a', b: 'codex:kq-b' } })).body;
    await H.hook('claude', 'kq-a', 'UserPromptSubmit', { prompt: 'step one' });
    assert.equal((await complete(H, run.id, run.execution.id, { requestId: 'k1', role: 'a', summary: 'did step one' })).status, 200);
    await reach(H, run.id, 's2', 'codex:kq-b'); // the prompt is in b's outbox in memory; nothing else was flushed yet
    await killHard(H);
  } catch (err) { await H.stop(); throw err; }
  H = await startHub({ home });
  try {
    const R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.status, 'running'); assert.equal(R0.step, 's2'); assert.equal(R0.execution.step, 's2'); assert.equal(R0.execution.state, 'open');
    const b = (await H.api('/api/sessions/codex:kq-b')).body;
    assert.equal(b.outbox.length, 1, 'the queued step prompt survived the crash'); assert.match(b.outbox[0].text, /next: did step one/);
    assert.equal(R0.history.filter((h) => h.event === 'delivered' && h.step === 's2').length, 1);
    const x1 = (await H.api(`/api/runs/${run.id}/executions`)).body.items.find((e) => e.step === 's1');
    assert.equal(x1.effects.state, 'done'); assert.ok(!R0.history.some((h) => h.event === 'resumed'), 'nothing to resume');
    // b picks it up at its next prompt and answers; the run goes on
    const r = await H.hook('codex', 'kq-b', 'UserPromptSubmit', { prompt: 'hi' });
    assert.match(ctxOf(r), /next: did step one/);
    await H.hook('codex', 'kq-b', 'Stop', { last_assistant_message: 'did step two' });
    const st = await H.until((s) => runOf(s, run.id)?.status === 'done');
    assert.equal(runOf(st, run.id).status, 'done');
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('a hub killed right after a review pause restarts paused, with the gate and the completed execution together', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-exec-gate-kill-'));
  let H = await startHub({ home });
  let run, since;
  try {
    const I = 'gk-i', R = 'gk-r';
    await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
    run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'T', maxRounds: 4, humanReview: 'all' } })).body;
    await H.hook('claude', I, 'UserPromptSubmit', { prompt: 'i1' });
    await H.hook('claude', I, 'Stop', { last_assistant_message: 'first increment' });
    await reach(H, run.id, 'review', `codex:${R}`);
    await H.hook('codex', R, 'UserPromptSubmit', { prompt: 'r1' });
    const rx = (await H.api(`/api/runs/${run.id}`)).body.execution.id;
    const pub = await publish(H, { runId: run.id, executionId: rx, role: 'reviewer', schema: 'review.v1', content: review('changes_requested', 'code', [item('r1', 'major', { file: 'src/a.js', lines: [5] })]) });
    assert.equal(pub.status, 201);
    assert.equal((await complete(H, run.id, rx, { requestId: 'g1', role: 'reviewer', artifactId: pub.body.artifact.id })).status, 200);
    const st = await H.until((s) => runOf(s, run.id)?.status === 'paused');
    since = runOf(st, run.id).gate.since;
    await killHard(H);
  } catch (err) { await H.stop(); throw err; }
  H = await startHub({ home });
  try {
    const R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.status, 'paused'); assert.equal(R0.gate?.step, 'review'); assert.equal(R0.gate.since, since); assert.equal(R0.gate.review.items.length, 1);
    assert.equal(R0.execution.state, 'completed'); assert.equal(R0.execution.effects, 'done');
    const x = (await H.api(`/api/runs/${run.id}/executions`)).body.items.find((e) => e.step === 'review');
    assert.equal(x.effects.state, 'done'); assert.equal(x.effects.outcome, 'review-gate');
    assert.ok(!R0.history.some((h) => h.event === 'resumed'), 'nothing was resumed or routed twice');
    const ok = await H.api(`/api/runs/${run.id}/gate`, { action: 'approve', since });
    assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.outcome, 'approved');
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('after an API completion, the Stop hook that hands the next instruction over keeps the turn; the reply in that turn answers it', async () => {
  const H = await startHub();
  try {
    const flow = { id: 'same-role', name: 'Same role twice', roles: { a: { label: 'A' }, b: { label: 'B' } }, params: {}, checks: {},
      steps: [{ id: 's1', role: 'a', prompt: 'step one', next: 's2' }, { id: 's2', role: 'a', prompt: 'step two: {{message}}', next: 'end' }, { id: 'end', role: 'b', prompt: 'the end', terminal: true }] };
    assert.equal((await H.api('/api/flows/same-role', flow, 'PUT')).status, 200);
    await H.hook('claude', 'bc-a', 'SessionStart', { source: 'startup' }); await H.hook('claude', 'bc-b', 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'same-role', bindings: { a: 'claude:bc-a', b: 'claude:bc-b' } })).body;
    await H.hook('claude', 'bc-a', 'UserPromptSubmit', { prompt: 'step one' });
    assert.equal((await complete(H, run.id, run.execution.id, { requestId: 'b1', role: 'a', summary: 'did step one' })).status, 200);
    await reach(H, run.id, 's2', 'claude:bc-a'); // a is still in its turn: the s2 prompt waits for its Stop
    // the Stop of the completed turn gets the next instruction as blocking feedback: the turn goes on
    let r = await H.hook('claude', 'bc-a', 'Stop', { last_assistant_message: 'finished step one' });
    assert.equal(r.body.decision, 'block'); assert.match(r.body.reason, /step two: did step one/);
    let R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.step, 's2'); assert.equal(R0.execution.state, 'open');
    // the reply, same turn, no new prompt: the answer to s2
    r = await H.hook('claude', 'bc-a', 'Stop', { last_assistant_message: 'did step two' });
    const st = await H.until((s) => runOf(s, run.id)?.status === 'done');
    R0 = runOf(st, run.id);
    assert.equal(R0.status, 'done');
    assert.equal(R0.history.find((h) => h.event === 'message' && h.step === 's2')?.message, 'did step two');
  } finally { await H.stop(); }
});

test('alternating roles with held hooks: the instruction handed over through a held Stop is answered in that same turn', async () => {
  const H = await startHub();
  try {
    const flow = { id: 'alternate', name: 'A B A', roles: { a: { label: 'A' }, b: { label: 'B' } }, params: {}, checks: {},
      steps: [{ id: 'a1', role: 'a', prompt: 'step one', next: 'b1' }, { id: 'b1', role: 'b', prompt: 'step two: {{message}}', next: 'a2' }, { id: 'a2', role: 'a', prompt: 'step three: {{message}}', next: 'end' }, { id: 'end', role: 'b', prompt: 'the end', terminal: true }] };
    assert.equal((await H.api('/api/flows/alternate', flow, 'PUT')).status, 200);
    await H.hook('claude', 'al-a', 'SessionStart', { source: 'startup' }); await H.hook('claude', 'al-b', 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'alternate', bindings: { a: 'claude:al-a', b: 'claude:al-b' }, hold: true })).body;
    await H.hook('claude', 'al-a', 'UserPromptSubmit', { prompt: 'step one' });
    assert.equal((await complete(H, run.id, run.execution.id, { requestId: 'al1', role: 'a', summary: 'did step one' })).status, 200);
    await reach(H, run.id, 'b1', 'claude:al-b');
    // a's Stop for the completed turn arrives while b works: in a hold run it waits in the hook for a's next instruction
    const bounded = (p, what) => Promise.race([p, sleep(15000).then(() => { throw new Error(`${what} did not come back in 15 s`); })]);
    const heldStop = H.hook('claude', 'al-a', 'Stop', { last_assistant_message: 'finished step one' });
    await H.until((s) => s.sessions.find((x) => x.id === 'claude:al-a')?.held);
    await H.hook('claude', 'al-b', 'UserPromptSubmit', { prompt: 'b' });
    // b's Stop routes a2 to a (through a's held hook) and is then held itself until the run comes back to b: not awaited yet
    const bStop = H.hook('claude', 'al-b', 'Stop', { last_assistant_message: 'did step two' });
    const got = await bounded(heldStop, "a's held Stop");
    assert.equal(got.body.decision, 'block', 'a2 reached a through its held Stop hook'); assert.match(got.body.reason, /step three: did step two/);
    // a's reply, same provider turn, no new prompt: the answer to a2; the end reaches b through its held hook
    await H.hook('claude', 'al-a', 'Stop', { last_assistant_message: 'did step three' });
    const gotB = await bounded(bStop, "b's held Stop");
    assert.equal(gotB.body.decision, 'block'); assert.match(gotB.body.reason, /the end/);
    const st = await H.until((s) => runOf(s, run.id)?.status === 'done');
    const R0 = runOf(st, run.id);
    assert.equal(R0.status, 'done');
    assert.deepEqual(R0.history.filter((h) => h.event === 'message').map((h) => [h.step, h.message]), [['a1', 'did step one'], ['b1', 'did step two'], ['a2', 'did step three']]);
  } finally { await H.stop(); }
});

test('a repeated old Stop of the API-completed turn is still ignored after the next turn started', async () => {
  const H = await startHub();
  try {
    const flow = { id: 'late-stop-dup', name: 'Late stop dup', roles: { a: { label: 'A' }, b: { label: 'B' } }, params: {}, checks: {},
      steps: [{ id: 's1', role: 'a', prompt: 'step one', next: 's2' }, { id: 's2', role: 'a', next: 'end' }, { id: 'end', role: 'b', prompt: 'the end', terminal: true }] };
    assert.equal((await H.api('/api/flows/late-stop-dup', flow, 'PUT')).status, 200);
    await H.hook('codex', 'ld-a', 'SessionStart', { source: 'startup' }); await H.hook('claude', 'ld-b', 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'late-stop-dup', bindings: { a: 'codex:ld-a', b: 'claude:ld-b' } })).body;
    await H.hook('codex', 'ld-a', 'UserPromptSubmit', { prompt: 'step one', turn_id: 't1' });
    assert.equal((await complete(H, run.id, run.execution.id, { requestId: 'd1', role: 'a', summary: 'did step one' })).status, 200);
    await H.until((s) => runOf(s, run.id)?.step === 's2');
    await H.hook('codex', 'ld-a', 'UserPromptSubmit', { prompt: 'turn two', turn_id: 't2' });
    assert.deepEqual((await H.hook('codex', 'ld-a', 'Stop', { last_assistant_message: 'done with step one', turn_id: 't1' })).body, {});
    // the same provider event again, past the hub's deduplication (a different hook payload shape): still turn t1's end
    assert.deepEqual((await H.hook('codex', 'ld-a', 'Stop', { last_assistant_message: 'done with step one', turn_id: 't1', stop_hook_active: true })).body, {});
    await sleep(300);
    let R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.step, 's2'); assert.equal(R0.execution.state, 'open'); assert.ok(!R0.history.some((h) => h.event === 'message' && h.step === 's2'), 'the repeated old Stop did not answer s2');
    await H.hook('codex', 'ld-a', 'Stop', { last_assistant_message: 'and now step two', turn_id: 't2' });
    const st = await H.until((s) => runOf(s, run.id)?.status === 'done');
    R0 = runOf(st, run.id);
    assert.equal(R0.status, 'done'); assert.equal(R0.history.find((h) => h.event === 'message' && h.step === 's2').message, 'and now step two');
  } finally { await H.stop(); }
});

test('an identical reply after a distinct instruction is an answer, not a repeat of the completed turn\'s Stop', async () => {
  const H = await startHub();
  try {
    const flow = { id: 'same-text', name: 'Same text', roles: { a: { label: 'A' }, b: { label: 'B' } }, params: {}, checks: {},
      steps: [{ id: 's1', role: 'a', prompt: 'step one', next: 's2' }, { id: 's2', role: 'a', prompt: 'step two', next: 'end' }, { id: 'end', role: 'b', prompt: 'the end', terminal: true }] };
    assert.equal((await H.api('/api/flows/same-text', flow, 'PUT')).status, 200);
    await H.hook('claude', 'st-a', 'SessionStart', { source: 'startup' }); await H.hook('claude', 'st-b', 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'same-text', bindings: { a: 'claude:st-a', b: 'claude:st-b' } })).body;
    await H.hook('claude', 'st-a', 'UserPromptSubmit', { prompt: 'step one' });
    assert.equal((await complete(H, run.id, run.execution.id, { requestId: 'st1', role: 'a', summary: 'did step one' })).status, 200);
    await reach(H, run.id, 's2', 'claude:st-a');
    let r = await H.hook('claude', 'st-a', 'Stop', { last_assistant_message: 'Done' });
    assert.equal(r.body.decision, 'block'); assert.match(r.body.reason, /step two/);
    // the continuation after blocking hook feedback (stop_hook_active): the same text is now the answer to s2, because the
    // instruction was handed over in between, not a repeat of the completed turn's Stop
    r = await H.hook('claude', 'st-a', 'Stop', { last_assistant_message: 'Done', stop_hook_active: true });
    const st = await H.until((s) => runOf(s, run.id)?.status === 'done');
    const R0 = runOf(st, run.id);
    assert.equal(R0.status, 'done');
    assert.equal(R0.history.find((h) => h.event === 'message' && h.step === 's2')?.message, 'Done');
  } finally { await H.stop(); }
});
