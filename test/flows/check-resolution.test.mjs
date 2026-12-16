// Current check status: a later pass of the same check resolves an earlier failure, a skip does not,
// waivers name one attempt, a successful end waits at a check gate, retries of past steps never reopen a run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startHub, makeRepo } from '../helpers.mjs';
import { emptyCheckState, applyChecks, waiveCheck, openFailures, checkKey, verdictOf, effectOf } from '../../server/flows/checks.mjs';
import { runOf, pending, openOf, checkAlerts, flow, SHELL, setup, answer, checksDone } from '../check-helpers.mjs';

test('check state (unit): identity, skip, supersede, exact-attempt waiver, stale late attempts', () => {
  const st = emptyCheckState();
  const sh = (attempt, seq, pass, ctx = { cwd: '/a', command: 'npm test' }, skipped = false) => ({ id: 'tests', label: 'Tests', type: 'shell', pass, skipped, attempt, seq, context: ctx, key: checkKey('tests', 'shell', ctx) });
  applyChecks(st, { ts: 1, step: 'implement', checks: [sh('a1', 1, false)] });
  assert.equal(openFailures(st).length, 1);
  applyChecks(st, { ts: 2, step: 'fix', checks: [sh('a2', 2, null, undefined, true)] });
  assert.equal(openFailures(st).length, 1, 'a skip never resolves');
  applyChecks(st, { ts: 3, step: 'fix', checks: [sh('a3', 3, true, { cwd: '/b', command: 'npm test' })] });
  applyChecks(st, { ts: 3, step: 'fix', checks: [{ ...sh('a4', 4, true), id: 'lint', key: checkKey('lint', 'shell', { cwd: '/a', command: 'npm test' }) }] });
  assert.equal(openFailures(st).length, 1, 'another workspace or check id does not resolve it');
  applyChecks(st, { ts: 4, step: 'fix', checks: [sh('a0', 0.5, true)] });
  assert.equal(openFailures(st)[0].attempt, 'a1', 'an older attempt finishing late is stale');
  assert.equal(waiveCheck(st, 'nope', 'r'), null);
  const ch = applyChecks(st, { ts: 5, step: 'fix', checks: [sh('a5', 5, false)] });
  assert.deepEqual(ch.map((c) => [c.type, c.resolution?.by || null]), [['resolved', 'superseded'], ['opened', null]]);
  assert.equal(waiveCheck(st, 'a1', 'old'), null, 'a superseded attempt cannot be waived');
  assert.equal(waiveCheck(st, 'a5', 'flaky timer').resolution.reason, 'flaky timer');
  assert.equal(openFailures(st).length, 0);
  applyChecks(st, { ts: 6, step: 'fix', checks: [sh('a6', 6, false)] });
  assert.equal(openFailures(st)[0].attempt, 'a6', 'a waiver does not cover the next failure');
  applyChecks(st, { ts: 7, step: 'fix', checks: [sh('a7', 7, true)] });
  assert.equal(openFailures(st).length, 0, 'the same identity passing resolves it');
  // a skipped shell check never resolves, whatever flags it carries
  applyChecks(st, { ts: 7, step: 'fix', checks: [sh('a7c', 7.6, false)] });
  applyChecks(st, { ts: 7, step: 'fix', checks: [{ ...sh('a7d', 7.7, null, undefined, true), lenient: true }] });
  assert.equal(openFailures(st).length, 1, 'only an optional schema check can accept');
  applyChecks(st, { ts: 7, step: 'fix', checks: [sh('a7e', 7.8, true)] });
  // an optional schema check: a plain-text answer is "accepted", a resolution of its own (not a pass)
  const fmt = (attempt, seq, extra) => ({ id: 'fmt', type: 'schema', attempt, seq, context: { role: 'reviewer' }, key: checkKey('fmt', 'schema', { role: 'reviewer' }), ...extra });
  applyChecks(st, { ts: 7, step: 'review', checks: [fmt('a7f', 7.85, { pass: false })] });
  const acc = applyChecks(st, { ts: 7, step: 'review-format', checks: [fmt('a7g', 7.9, { pass: null, skipped: true, lenient: true })] });
  assert.equal(acc[0].resolution.by, 'accepted');
  assert.equal(openFailures(st).length, 0);
  // identities are tuples: no delimiter makes two contexts collide
  assert.notEqual(checkKey('tests', 'shell', { cwd: '/a|b', command: 'c' }), checkKey('tests', 'shell', { cwd: '/a', command: 'b|c' }));
  assert.notEqual(checkKey('a', 'regex', { role: 'b' }), checkKey('a', 'regex', { role: 'b', unverified: 'x' }));
  // a re-run of an older message never overrides the judgement of a newer one
  const ok = (attempt, seq, basis, pass) => ({ id: 'ok', type: 'regex', attempt, seq, basis, pass, context: { role: 'implementer' }, key: checkKey('ok', 'regex', { role: 'implementer' }) });
  applyChecks(st, { ts: 8, step: 'fix', checks: [ok('b1', 20, 2000, false)] });
  applyChecks(st, { ts: 9, step: 'implement', checks: [ok('b2', 21, 1000, true)] });
  assert.equal(openFailures(st).map((f) => f.attempt).join(), 'b1', 'older evidence is stale');
  applyChecks(st, { ts: 9, step: 'fix', checks: [ok('b3', 22, 3000, true)] });
  const msg = (role, attempt, seq, pass) => ({ id: 'fmt', type: 'schema', pass, attempt, seq, context: { role }, key: checkKey('fmt', 'schema', { role }) });
  applyChecks(st, { ts: 8, step: 'review', checks: [msg('reviewer', 'a8', 8, false)] });
  applyChecks(st, { ts: 9, step: 'plan', checks: [msg('planner', 'a9', 9, true)] });
  assert.equal(openFailures(st).length, 1, 'a message check of another role does not resolve it');
});

test('unknown interrupted results remain retriable and waivable without claiming failure or pass', () => {
  const state = emptyCheckState(), context = { cwd: '/repo', command: 'npm test' };
  const check = { id: 'tests', type: 'shell', pass: null, skipped: false, interrupted: true, attempt: 'a1', seq: 1, context, key: checkKey('tests', 'shell', context) };
  assert.equal(verdictOf(check), 'unknown');
  const changes = applyChecks(state, { ts: 1, step: 'implement', checks: [check] });
  assert.equal(effectOf(state, changes, check, 'implement').effect, 'unknown');
  assert.equal(state.items[check.key].last.verdict, 'unknown');
  assert.equal(openFailures(state)[0].interrupted, true);
  applyChecks(state, { ts: 2, step: 'implement', checks: [{ ...check, attempt: 'a2', seq: 2, interrupted: false, skipped: true, cancelled: true }] });
  assert.equal(openFailures(state)[0].attempt, 'a1', 'cancelling a retry leaves the original result unknown');
  const waived = waiveCheck(state, 'a1', 'Verification ran externally');
  assert.equal(waived.resolution.by, 'waiver'); assert.equal(openFailures(state).length, 0);
  assert.equal(state.items[check.key].closed[0].verdict, 'unknown');
  applyChecks(state, { ts: 3, step: 'implement', checks: [{ ...check, attempt: 'a3', seq: 3 }] });
  applyChecks(state, { ts: 4, step: 'implement', checks: [{ ...check, attempt: 'a4', seq: 4, interrupted: false, pass: true }] });
  assert.equal(openFailures(state).length, 0); assert.equal(state.items[check.key].closed.at(-1).resolution.by, 'pass');
});

test('fail on implement, pass on fix: the failure and only its alert resolve; another check stays open, holds the approval until waived', async () => {
  const H = await startHub();
  try {
    const { run, I, R } = await setup(H, flow('cr-a', ['tests', 'lint'], SHELL));
    let r = await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    assert.equal(openOf(r).length, 2);
    let st = await H.until((s) => checkAlerts(s, run.id).length === 2);
    const testsAlert = checkAlerts(st, run.id).find((a) => a.check.checkId === 'tests');
    fs.writeFileSync(path.join(H.tmp, 'pass.flag'), '');
    const flow2 = { ...flow('cr-a', ['tests', 'lint'], SHELL) }; flow2.steps = flow2.steps.map((s) => (s.id === 'fix' ? { ...s, checks: ['tests'] } : s));
    // the global definition changes; the run keeps its snapshot (fix still runs both checks)
    assert.equal((await H.api('/api/flows/cr-a', flow2, 'PUT')).status, 200);
    r = await answer(H, run.id, R, 'review', 'CHANGES REQUESTED: more', (x) => x.step === 'fix');
    r = await answer(H, run.id, I, 'fix', 'fixed', checksDone(2));
    assert.deepEqual(openOf(r).map((f) => f.id), ['lint'], 'tests passed on fix; lint failed again');
    st = (await H.api('/api/state')).body;
    const a = st.alerts.find((x) => x.id === testsAlert.id);
    assert.equal(a.resolved.by, 'pass'); assert.equal(a.resolved.step, 'fix'); assert.equal(a.resolved.failedAttempt, testsAlert.check.attempt); assert.equal(a.acked, false, 'resolved, not acknowledged');
    const lint = checkAlerts(st, run.id).filter((x) => x.check.checkId === 'lint');
    assert.deepEqual(lint.map((x) => x.resolved?.by || null).sort(), [null, 'superseded'].sort(), 'the newer lint failure has its own open alert');
    // Delivery notices have their own lifecycle. Only the exact prompts already handed over
    // have cleared, independently of the test passing. The new review prompt still waits.
    st = await H.until(s => pending(s, R));
    const handedOver = new Set();
    for (const sid of [I, R]) {
      const session = (await H.api(`/api/sessions/${sid}`)).body;
      for (const m of session.messages) if (m.direction === 'in' && m.deliveredAt) handedOver.add(`unreachable:${sid}:${m.id}`);
    }
    const notices = st.alerts.filter(x => x.runId === run.id && !x.check);
    assert.ok(notices.some(x => x.sessionId === R && !x.resolved), 'pending review still has its alert');
    assert.equal(handedOver.size, 3, 'implement, review and fix were delivered');
    for (const notice of notices) {
      assert.equal(notice.acked, false);
      assert.equal(notice.resolved?.by, handedOver.has(notice.key) ? 'message-delivered' : undefined, 'only a matching delivery can clear a notice');
    }
    // the reviewer approves: the run must not finish with lint failing
    r = await answer(H, run.id, R, 'review', 'APPROVED', (x) => x.status === 'paused');
    assert.equal(r.gate.kind, 'checks'); assert.equal(r.gate.to, 'finish'); assert.equal(r.outcome, null);
    assert.ok(!pending((await H.api('/api/state')).body, I), 'nothing delivered to the implementer');
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'continue' })).status, 409);
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'approve' })).status, 400, 'review actions do not apply to a check gate');
    const adv = await H.api(`/api/runs/${run.id}/advance`, { stepId: 'finish' });
    assert.equal(adv.body.status, 'paused', 'manual advance to the end is held as well'); assert.equal(adv.body.gate.kind, 'checks');
    const lintOpen = openOf(adv.body)[0];
    assert.equal((await H.api(`/api/runs/${run.id}/waive-check`, { attempt: lintOpen.attempt, reason: '  ' })).status, 400, 'a reason is required');
    assert.equal((await H.api(`/api/runs/${run.id}/waive-check`, { attempt: 'a999', reason: 'x' })).status, 409);
    const w = await H.api(`/api/runs/${run.id}/waive-check`, { attempt: lintOpen.attempt, reason: 'lint runs in CI only' });
    assert.equal(w.status, 200); assert.equal(w.body.open.length, 0);
    st = (await H.api('/api/state')).body;
    const lr = st.alerts.find((x) => x.check?.attempt === lintOpen.attempt);
    assert.equal(lr.resolved.by, 'waiver'); assert.equal(lr.resolved.reason, 'lint runs in CI only');
    r = runOf(st, run.id);
    assert.equal(r.status, 'paused', 'a waiver alone does not continue');
    assert.ok(r.history.some((h) => h.event === 'check-waived' && h.attempt === lintOpen.attempt && h.note === 'lint runs in CI only'));
    const done = await H.api(`/api/runs/${run.id}/gate`, { action: 'continue' });
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.status, 'done'); assert.equal(done.body.outcome, 'approved');
    st = (await H.api('/api/state')).body;
    assert.ok(st.alerts.filter((x) => x.runId === run.id && /cannot finish/.test(x.title)).every((x) => x.resolved), 'the gate alerts are over');
    assert.ok(done.body.history.filter((h) => h.event === 'checks').length >= 2, 'the attempts are all still in the history');
  } finally { await H.stop(); }
});

test('a pass in another workspace does not resolve; a retry of the past step re-runs where it failed', async () => {
  const H = await startHub();
  try {
    const A = path.join(H.tmp, 'ws-a'), B = path.join(H.tmp, 'ws-b');
    fs.mkdirSync(A); fs.mkdirSync(B); fs.writeFileSync(path.join(B, 'pass.flag'), '');
    const { run, I, R } = await setup(H, flow('cr-b', ['tests'], SHELL));
    await answer(H, run.id, I, 'implement', 'implemented', checksDone(1), { cwd: A });
    await answer(H, run.id, R, 'review', 'CHANGES REQUESTED', (x) => x.step === 'fix');
    let r = await answer(H, run.id, I, 'fix', 'fixed elsewhere', checksDone(2), { cwd: B });
    assert.equal(r.history.filter((h) => h.event === 'checks').at(-1).checks[0].pass, true);
    assert.equal(openOf(r).length, 1, 'the failure in ws-a stays open');
    assert.equal(openOf(r)[0].context.cwd, fs.realpathSync(A));
    await H.until((s) => runOf(s, run.id)?.step === 'review' && pending(s, R)); // checks are recorded before routing finishes
    fs.writeFileSync(path.join(A, 'pass.flag'), '');
    const rt = await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement' });
    assert.equal(rt.status, 200, JSON.stringify(rt.body)); assert.equal(rt.body.checks[0].pass, true); assert.equal(rt.body.open.length, 0);
    r = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(r.step, 'review', 'a retry does not route'); assert.equal(r.history.at(-1).retry, true);
    assert.equal((await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'review' })).status, 400, 'review has no checks');
    assert.equal((await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'nope' })).status, 400);
  } finally { await H.stop(); }
});

test('fail then skipped stays unresolved; the approval waits; a real pass on retry lets it continue', async () => {
  const H = await startHub();
  try {
    const repo = makeRepo(path.join(H.tmp, 'repo'));
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x');
    const { run, I, R } = await setup(H, flow('cr-c', ['clean'], { clean: { type: 'git-clean', label: 'Tree clean' } }));
    let r = await answer(H, run.id, I, 'implement', 'implemented', checksDone(1), { cwd: repo });
    assert.equal(openOf(r).length, 1);
    fs.renameSync(path.join(repo, '.git'), path.join(repo, '.git-away')); // git status fails: the check is skipped
    await answer(H, run.id, R, 'review', 'CHANGES REQUESTED', (x) => x.step === 'fix');
    r = await answer(H, run.id, I, 'fix', 'fixed', checksDone(2), { cwd: repo });
    assert.equal(r.history.filter((h) => h.event === 'checks').at(-1).checks[0].skipped, true);
    assert.equal(openOf(r).length, 1, 'skipped does not clear the failure');
    r = await answer(H, run.id, R, 'review', 'APPROVED', (x) => x.status === 'paused');
    assert.equal(r.gate.kind, 'checks');
    fs.renameSync(path.join(repo, '.git-away'), path.join(repo, '.git'));
    fs.rmSync(path.join(repo, 'dirty.txt'));
    const rt = await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement', checkId: 'clean' });
    assert.equal(rt.status, 200); assert.equal(rt.body.open.length, 0);
    r = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(r.status, 'paused', 'the retry does not continue by itself');
    const done = await H.api(`/api/runs/${run.id}/gate`, { action: 'continue' });
    assert.equal(done.body.status, 'done'); assert.equal(done.body.outcome, 'approved');
  } finally { await H.stop(); }
});

test('human review approval of a run with a failed test waits at the check gate', async () => {
  const H = await startHub();
  try {
    // self-contained: a review gate on a structured review (does not depend on the built-in flows' gate parameters)
    const f = flow('cr-hg', ['tests'], { tests: { type: 'shell', label: 'Tests pass', command: 'exit 3' }, rs: { type: 'schema', label: 'Review format', schema: 'review.v1' } });
    Object.assign(f.steps.find((x) => x.id === 'review'), { checks: ['rs'], gate: true, route: { field: { path: 'verdict', map: { approve: 'finish', changes_requested: 'fix', blocked: 'giveup' } }, default: 'fix' } });
    const { run, I, R } = await setup(H, f);
    await answer(H, run.id, I, 'implement', 'done', checksDone(1));
    const review = { schema: 'review.v1', subject: 'code', verdict: 'changes_requested', summary: 'Fine apart from one nit.', items: [{ id: 'r1', severity: 'nit', kind: 'clarity', file: 'a.js', lines: [1], step: null, title: 'Name', detail: 'Rename.', suggestion: 'Rename it.' }], notes: null };
    const r = await answer(H, run.id, R, 'review', `Review.\n\`\`\`json\n${JSON.stringify(review)}\n\`\`\``, (x) => x.status === 'paused');
    assert.equal(r.gate.kind, undefined, 'the review gate first');
    const ok = await H.api(`/api/runs/${run.id}/gate`, { action: 'approve', note: 'ship it' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, 'paused'); assert.equal(ok.body.gate.kind, 'checks'); assert.equal(ok.body.gate.to, 'finish');
    assert.equal(ok.body.artifacts.reviews.at(-1).verdict, 'approve', 'the owner approval is kept');
  } finally { await H.stop(); }
});

test('retry of a past step on a stopped run records a new attempt without reopening it or prompting anyone; concurrent retries are refused', async () => {
  const H = await startHub();
  try {
    const slow = { tests: { type: 'shell', label: 'Tests pass', command: 'sleep 1; test -f pass.flag' } };
    const { run, I, R } = await setup(H, flow('cr-d', ['tests'], slow));
    let r = await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    assert.equal(openOf(r).length, 1);
    await H.until((s) => runOf(s, run.id).step === 'review' && pending(s, R)); // routing over: a retry during it is refused
    // a retry still running when the run is stopped: its result is recorded, the stop stands
    const late = H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement' });
    await new Promise((res) => setTimeout(res, 200));
    assert.equal((await H.api(`/api/runs/${run.id}/advance`, { stepId: 'finish' })).status, 409, 'no manual routing while a retry runs');
    assert.equal((await H.api(`/api/runs/${run.id}/stop`, {})).body.status, 'stopped');
    assert.equal((await late).status, 200);
    let st = (await H.api('/api/state')).body;
    assert.equal(runOf(st, run.id).status, 'stopped'); assert.equal(openOf(runOf(st, run.id)).length, 1, 'still failing');
    const before = { pend: st.sessions.map((s) => [s.id, s.pendingCount]), hist: runOf(st, run.id).history.length };
    assert.equal((await H.api(`/api/runs/${run.id}/retry-checks`, {})).status, 400, 'a finished run needs the step');
    fs.writeFileSync(path.join(H.tmp, 'pass.flag'), '');
    const first = H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement' });
    await new Promise((res) => setTimeout(res, 200));
    assert.equal((await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement' })).status, 409, 'one retry at a time');
    assert.equal((await H.api(`/api/runs/${run.id}/waive-check`, { attempt: openOf(r)[0].attempt, reason: 'x' })).status, 409, 'no waiver while a retry runs');
    const res = await first;
    assert.equal(res.status, 200); assert.equal(res.body.checks[0].pass, true);
    st = (await H.api('/api/state')).body;
    r = runOf(st, run.id);
    assert.equal(r.status, 'stopped'); assert.equal(r.outcome, 'stopped'); assert.equal(r.expecting, null);
    assert.deepEqual(r.history.slice(before.hist).map((h) => h.event), ['checks'], 'only the new attempt is recorded');
    assert.deepEqual(st.sessions.map((s) => [s.id, s.pendingCount]), before.pend, 'nothing queued for any session');
    assert.equal(openOf(r).length, 0);
    assert.ok(checkAlerts(st, run.id).every((a) => a.resolved), 'its alert resolved');
  } finally { await H.stop(); }
});

test('restart: the state persists; a legacy run (no state, old alert key, finished as approved) is inferred, keeps its status, and a retry resolves it', async () => {
  let H = await startHub();
  const home = H.tmp;
  let runId, legacyId;
  try {
    const one = await setup(H, flow('cr-e', ['tests'], SHELL));
    runId = one.run.id;
    await answer(H, runId, one.I, 'implement', 'implemented', checksDone(1));
    await answer(H, runId, one.R, 'review', 'APPROVED', (x) => x.status === 'paused');
    const two = await setup(H, flow('cr-e', ['tests'], SHELL));
    legacyId = two.run.id;
    await answer(H, legacyId, two.I, 'implement', 'implemented', checksDone(1));
    await H.until((s) => checkAlerts(s, legacyId).length === 1);
  } finally { await H.stop(); }
  // Rewrite the second run as an older hub stored it: no check state, results without ids, the old alert key; it ended approved.
  const db = new DatabaseSync(path.join(home, 'hub', 'state.db'));
  const row = db.prepare('SELECT data FROM runs WHERE id = ?').get(legacyId);
  const data = JSON.parse(row.data);
  delete data.checkState; delete data.stepMessages;
  for (const h of data.history) if (h.event === 'checks') h.checks = h.checks.map(({ attempt, seq, key, context, round, ...c }) => c);
  Object.assign(data, { status: 'done', outcome: 'approved', endedAt: Date.now(), expecting: null });
  // launched roles, like the production run this models: the launch record is the historical folder
  data.launch = { implementer: { cwd: home, sessionId: data.bindings.implementer, state: 'registered' }, reviewer: { cwd: home, sessionId: data.bindings.reviewer, state: 'registered' } };
  db.prepare('UPDATE runs SET data = ?, status = ? WHERE id = ?').run(JSON.stringify(data), 'done', legacyId);
  for (const a of db.prepare('SELECT id, data FROM alerts').all()) {
    const x = JSON.parse(a.data);
    if (x.runId !== legacyId || !x.check) continue;
    const { check, ...rest } = x; rest.key = `check:${legacyId}:implement:tests:1`;
    db.prepare('UPDATE alerts SET data = ? WHERE id = ?').run(JSON.stringify(rest), a.id);
  }
  db.close();
  H = await startHub({ home });
  try {
    let st = (await H.api('/api/state')).body;
    const kept = runOf(st, runId);
    assert.equal(openOf(kept).length, 1, 'persisted state after restart'); assert.equal(kept.checkState.inferred, undefined);
    assert.equal(kept.status, 'paused'); assert.equal(kept.gate.kind, 'checks', 'the check gate survives the restart');
    assert.equal((await H.api(`/api/runs/${runId}/gate`, { action: 'continue' })).status, 409);
    const legacy = runOf(st, legacyId);
    assert.equal(legacy.status, 'done', 'a finished run stays finished'); assert.equal(legacy.gate ?? null, null);
    assert.ok(legacy.checkState.inferred, 'inferred from the history');
    assert.equal(openOf(legacy).length, 1, 'the historical failure is still unresolved');
    assert.equal(openOf(legacy)[0].context.command, 'test -f pass.flag');
    const old = st.alerts.find((a) => a.key === `check:${legacyId}:implement:tests:1`);
    assert.ok(old && !old.resolved);
    fs.writeFileSync(path.join(home, 'pass.flag'), '');
    const rt = await H.api(`/api/runs/${legacyId}/retry-checks`, { step: 'implement' });
    assert.equal(rt.status, 200, JSON.stringify(rt.body)); assert.equal(rt.body.open.length, 0);
    st = (await H.api('/api/state')).body;
    assert.equal(st.alerts.find((a) => a.id === old.id).resolved.by, 'pass', 'the legacy alert matched by run, step and check');
    assert.ok(!st.alerts.find((a) => a.runId === runId && a.check).resolved, 'the other run keeps its alert');
    assert.equal(runOf(st, legacyId).status, 'done');
  } finally { await H.stop(); }
  // and once more: the inferred, now resolved state was persisted
  H = await startHub({ home });
  try {
    const st = (await H.api('/api/state')).body;
    assert.equal(openOf(runOf(st, legacyId)).length, 0);
    assert.equal(openOf(runOf(st, runId)).length, 1);
    const f = openOf(runOf(st, runId))[0];
    assert.equal((await H.api(`/api/runs/${runId}/waive-check`, { attempt: f.attempt, reason: 'accepted after restart' })).status, 200);
    const done = await H.api(`/api/runs/${runId}/gate`, { action: 'continue' });
    assert.equal(done.body.status, 'done'); assert.equal(done.body.outcome, 'approved');
  } finally { await H.stop(); }
});

test('legacy inference uses historical roles and launch folders only; what it cannot recover stays unverified', async () => {
  const { FlowEngine } = await import('../../server/flows/engine.mjs');
  const os = await import('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-legacy-'));
  const A = path.join(tmp, 'a'), B = path.join(tmp, 'b'); fs.mkdirSync(A); fs.mkdirSync(B);
  const rows = [{ role: 'implementer', sessionId: 'claude:s', boundAt: 0, unboundAt: 1001.5 }, { role: 'reviewer', sessionId: 'codex:t', boundAt: 0, unboundAt: 1001.5 },
    { role: 'reviewer', sessionId: 'claude:s', boundAt: 1001.5, unboundAt: null }, { role: 'implementer', sessionId: 'codex:t', boundAt: 1001.5, unboundAt: null }];
  const hub = { log() {}, alert() {}, resolveAlerts() { return 0; }, save() {}, emit() {}, runs: {}, sessions: { 'claude:s': { id: 'claude:s', cwd: B }, 'codex:t': { id: 'codex:t', cwd: B } }, db: { runSessions: () => rows } };
  const eng = new FlowEngine(hub, null, { userDir: path.join(tmp, 'flows') });
  const f = flow('legacy', ['tests', 'fmt'], { tests: { type: 'shell', label: 'Tests', command: 'npm test', cwd: '{{roles.implementer.cwd}}' }, fmt: { type: 'regex', label: 'Format', pattern: 'OK' } });
  f.steps.find((x) => x.id === 'review').checks = ['fmt'];
  const t = 1000;
  const mk = (launch) => ({
    id: 'L1', flowId: 'legacy', flow: f, status: 'done', outcome: 'approved', params: {}, visits: {}, launch,
    bindings: { implementer: 'codex:t', reviewer: 'claude:s' }, // swapped after the turns below
    history: [
      { ts: t, step: 'implement', role: 'implementer', sessionId: 'claude:s', event: 'message', message: 'nope' },
      { ts: t + 1, step: 'implement', sessionId: 'claude:s', event: 'checks', checks: [{ id: 'tests', label: 'Tests', pass: false, skipped: false, detail: '$ npm test\nexit 1\n' }, { id: 'fmt', label: 'Format', pass: false, skipped: false, detail: 'no match' }] },
      { ts: t + 2, step: 'review', role: 'reviewer', sessionId: 'claude:s', event: 'message', message: 'OK' },
      { ts: t + 3, step: 'review', sessionId: 'claude:s', event: 'checks', checks: [{ id: 'fmt', label: 'Format', pass: true, skipped: false, detail: 'matched' }] },
    ],
  });
  try {
    const launched = mk({ implementer: { cwd: A, sessionId: 'claude:s' }, reviewer: { cwd: B, sessionId: 'codex:t' } });
    const st = eng.checkState(launched);
    const open = openFailures(st);
    assert.deepEqual(open.map((x) => x.id).sort(), ['fmt', 'tests'], 'the reviewer pass by the same session did not clear the implementer failure');
    assert.equal(open.find((x) => x.id === 'fmt').context.role, 'implementer', 'the role recorded with the turn');
    const tests = open.find((x) => x.id === 'tests');
    assert.equal(tests.context.cwd, fs.realpathSync(A), 'the launch folder, not where the session is now');
    assert.equal(tests.context.inferred, 'launch'); assert.equal(tests.context.command, 'npm test');
    // bound sessions: no launch record, so the folder is unknown — never the session's present folder
    const bound = mk(null);
    const t2 = openFailures(eng.checkState(bound)).find((x) => x.id === 'tests');
    assert.ok(t2.context.unverified, 'unverified'); assert.equal(t2.context.cwd, null);
    // and an unverified identity is never resolved by a later pass in a real folder
    const run3 = mk(null); eng.checkState(run3);
    applyChecks(run3.checkState, { ts: t + 9, step: 'fix', checks: [{ id: 'tests', type: 'shell', pass: true, attempt: 'a1', seq: 99, context: { cwd: B, command: 'npm test' }, key: checkKey('tests', 'shell', { cwd: B, command: 'npm test' }) }] });
    assert.ok(openFailures(run3.checkState).some((x) => x.id === 'tests'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('an approval sent while a retry runs waits for it; the retry fails, so the approval pauses at the check gate', async () => {
  const H = await startHub();
  try {
    const slow = { tests: { type: 'shell', label: 'Tests pass', command: 'sleep 1; test -f pass.flag' } };
    fs.writeFileSync(path.join(H.tmp, 'pass.flag'), '');
    const { run, I, R } = await setup(H, flow('cr-r1', ['tests'], slow));
    let r = await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    assert.equal(openOf(r).length, 0, 'passed first');
    await H.until((s) => runOf(s, run.id).step === 'review' && pending(s, R));
    fs.rmSync(path.join(H.tmp, 'pass.flag'));
    const retry = H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement' });
    await new Promise((res) => setTimeout(res, 200));
    const [agent, raw] = R.split(':');
    await H.hook(agent, raw, 'UserPromptSubmit', { prompt: 'rv' });
    await H.hook(agent, raw, 'Stop', { last_assistant_message: 'APPROVED' });
    await new Promise((res) => setTimeout(res, 300));
    r = runOf((await H.api('/api/state')).body, run.id);
    assert.equal(r.status, 'running', 'the approval is not routed while the retry runs'); assert.equal(r.outcome, null);
    assert.equal((await retry).body.checks[0].pass, false);
    r = runOf(await H.until((s) => runOf(s, run.id).status !== 'running'), run.id);
    assert.equal(r.status, 'paused'); assert.equal(r.gate.kind, 'checks'); assert.equal(r.gate.to, 'finish');
    assert.ok(r.history.some((h) => h.event === 'message' && h.message === 'APPROVED'), 'the reviewer reply is kept');
  } finally { await H.stop(); }
});

test('a retry that arrives while an approval is being routed is decided before the run ends', async () => {
  const H = await startHub();
  try {
    const defs = { tests: { type: 'shell', label: 'Tests pass', command: 'sleep 1; test -f pass.flag' }, slowrev: { type: 'shell', label: 'Slow review check', command: 'sleep 1' } };
    fs.writeFileSync(path.join(H.tmp, 'pass.flag'), '');
    const f = flow('cr-r1b', ['tests'], defs);
    f.steps.find((x) => x.id === 'review').checks = ['slowrev'];
    const { run, I, R } = await setup(H, f);
    let r = await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    assert.equal(openOf(r).length, 0);
    await H.until((s) => runOf(s, run.id).step === 'review' && pending(s, R));
    fs.rmSync(path.join(H.tmp, 'pass.flag'));
    const [agent, raw] = R.split(':');
    await H.hook(agent, raw, 'UserPromptSubmit', { prompt: 'rv' });
    await H.hook(agent, raw, 'Stop', { last_assistant_message: 'APPROVED' }); // its own check round now runs for 1 s
    await new Promise((res) => setTimeout(res, 300));
    const rt = await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement' }); // arrives while the approval is routing
    assert.equal(rt.status, 200); assert.equal(rt.body.checks[0].pass, false);
    r = runOf(await H.until((s) => runOf(s, run.id).status !== 'running'), run.id);
    assert.equal(r.status, 'paused', 'the queued retry failed: the approval waits'); assert.equal(r.gate.kind, 'checks'); assert.equal(r.outcome, null);
    assert.deepEqual(r.history.filter((h) => h.event === 'checks').map((h) => `${h.step}${h.retry ? '*' : ''}`), ['implement', 'review', 'implement*']);
  } finally { await H.stop(); }
});

test('a multi-check retry overlapping a new turn cannot clear that turn\'s failure; neither can a later re-run of the older message', async () => {
  const H = await startHub();
  try {
    const defs = { slow: { type: 'shell', label: 'Slow', command: 'sleep 1' }, ok: { type: 'regex', label: 'Says OK', pattern: 'OK' } };
    const { run, I, R } = await setup(H, flow('cr-r2', ['slow', 'ok'], defs));
    await answer(H, run.id, I, 'implement', 'OK implemented', checksDone(1));
    await answer(H, run.id, R, 'review', 'CHANGES REQUESTED', (x) => x.step === 'fix');
    await H.until((s) => pending(s, I));
    const retry = H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement' });
    await new Promise((res) => setTimeout(res, 200));
    const [agent, raw] = I.split(':');
    await H.hook(agent, raw, 'UserPromptSubmit', { prompt: 'fx' });
    await H.hook(agent, raw, 'Stop', { last_assistant_message: 'not good' });
    const rt = await retry;
    assert.equal(rt.status, 200); assert.ok(rt.body.checks.every((c) => c.pass), 'the old implement message still says OK');
    let r = runOf(await H.until((s) => runOf(s, run.id).history.filter((h) => h.event === 'checks').length >= 4), run.id);
    const rounds = r.history.filter((h) => h.event === 'checks').map((h) => `${h.step}${h.retry ? '*' : ''}`);
    assert.deepEqual(rounds, ['implement', 'implement*', 'fix'], 'rounds never overlap: the retry finished before the turn was checked');
    assert.deepEqual(openOf(r).map((f) => `${f.id}@${f.step}`), ['ok@fix']);
    await H.until((s) => runOf(s, run.id).step === 'review' && pending(s, R));
    const again = await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement', checkId: 'ok' });
    assert.equal(again.status, 200, JSON.stringify(again.body)); assert.equal(again.body.effects[0].effect, 'stale');
    r = (await H.api(`/api/runs/${run.id}`)).body;
    assert.deepEqual(openOf(r).map((f) => `${f.id}@${f.step}`), ['ok@fix'], 'the older message is stale evidence');
  } finally { await H.stop(); }
});

test('a blocked manual advance keeps every hold and binding; implicit completion without a route waits too', async () => {
  const H = await startHub();
  try {
    // hold: true, so the implementer stays held in its Stop hook while the reviewer works
    const hf = flow('cr-r3', ['tests'], SHELL);
    hf.steps.push({ id: 'accept', role: 'reviewer', terminal: true, outcome: 'approved' }); // a successful end owned by the other role
    assert.equal((await H.api('/api/flows/cr-r3', hf, 'PUT')).status, 200);
    const I2 = 'h-i', R2 = 'h-r';
    await H.hook('claude', I2, 'SessionStart', { source: 'startup' }); await H.hook('codex', R2, 'SessionStart', { source: 'startup' });
    const run2 = (await H.api('/api/runs', { flowId: 'cr-r3', bindings: { implementer: `claude:${I2}`, reviewer: `codex:${R2}` }, hold: true })).body;
    await H.until((s) => pending(s, `claude:${I2}`));
    await H.hook('claude', I2, 'UserPromptSubmit', { prompt: 'im' });
    const held = H.hook('claude', I2, 'Stop', { last_assistant_message: 'implemented' }); // held until released
    let st = await H.until((s) => runOf(s, run2.id).step === 'review' && s.hub.holds.includes(`claude:${I2}`) && openOf(runOf(s, run2.id)).length === 1);
    assert.ok(st.hub.holds.includes(`claude:${I2}`), 'the implementer is held while the reviewer works');
    const adv = await H.api(`/api/runs/${run2.id}/advance`, { stepId: 'accept' });
    assert.equal(adv.body.status, 'paused'); assert.equal(adv.body.gate.kind, 'checks'); assert.equal(adv.body.gate.to, 'accept');
    st = (await H.api('/api/state')).body;
    assert.ok(st.hub.holds.includes(`claude:${I2}`), 'still held after the blocked advance (nothing released)');
    assert.deepEqual(runOf(st, run2.id).bindings, { implementer: `claude:${I2}`, reviewer: `codex:${R2}` });
    assert.equal(st.sessions.find((x) => x.id === `claude:${I2}`).runId, run2.id, 'still bound to the run');
    await H.api(`/api/runs/${run2.id}/stop`, {});
    await held;
    // a flow whose reviewer can end the run without a route (verdict only, no default)
    const nf = flow('cr-r4', ['tests'], SHELL);
    nf.steps.find((x) => x.id === 'review').route = { verdict: [{ pattern: '^APPROVED', to: 'finish' }] };
    const three = await setup(H, nf);
    await answer(H, three.run.id, three.I, 'implement', 'implemented', checksDone(1));
    const r = await answer(H, three.run.id, three.R, 'review', 'looks fine to me', (x) => x.status !== 'running');
    assert.equal(r.status, 'paused', 'no route is a successful end: it waits'); assert.equal(r.gate.kind, 'checks'); assert.equal(r.gate.to, null);
    const f = openOf(r)[0];
    await H.api(`/api/runs/${three.run.id}/waive-check`, { attempt: f.attempt, reason: 'known failure, tracked separately' });
    const done = await H.api(`/api/runs/${three.run.id}/gate`, { action: 'continue' });
    assert.equal(done.body.status, 'done'); assert.equal(done.body.outcome, 'done');
  } finally { await H.stop(); }
});
