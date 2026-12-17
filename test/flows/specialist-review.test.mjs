// Parallel specialist review: one implementer, read-only reviewers on the same tested commit, one owner decision per round.
// Every hub, HOME, database and Git checkout here is disposable (startCodeHub's temp folder, removed after each test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startCodeHub as startHub } from '../code-fixture.mjs';
import { validateFlow } from '../../server/flows/engine.mjs';
import { classify, consolidate, feedbackText, specialistErrors, Specialists, verification } from '../../server/flows/specialists.mjs';

const FLOW = JSON.parse(fs.readFileSync(new URL('../../flows/specialist-review.json', import.meta.url)));
const block = (o) => `Review follows.\n\`\`\`json\n${JSON.stringify(o, null, 1)}\n\`\`\``;
const review = (verdict, items, reviewedCommit, summary = 'Summary of this review.') => ({ schema: 'review.v1', subject: 'code', verdict, summary, items, notes: null, ...(reviewedCommit ? { reviewedCommit } : {}) });
const item = (id, severity, title, kind = 'bug') => ({ id, severity, kind, file: 'src/a.js', lines: [5, 9], step: null, title, detail: `Why ${title} matters.`, suggestion: 'Do this.' });
const runOf = (st, id) => st.runs.find((x) => x.id === id);
const kids = (st, id) => st.runs.filter((x) => x.parentRunId === id);
const pendingOf = (st, sid) => st.sessions.find((x) => x.id === sid)?.pendingCount || 0;
const ctxOf = (r) => r.body?.hookSpecificOutput?.additionalContext || '';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (H, msg) => { git(H.repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', msg); return git(H.repo, 'rev-parse', 'HEAD'); };
const cleanup = (H) => async () => { await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); };

/** Three sessions and a run of the built-in flow. */
async function setup(H, tag, params = {}) {
  const ids = { I: `claude:${tag}-i`, C: `codex:${tag}-c`, T: `codex:${tag}-t` };
  await H.hook('claude', `${tag}-i`, 'SessionStart', { source: 'startup' });
  await H.hook('codex', `${tag}-c`, 'SessionStart', { source: 'startup' });
  await H.hook('codex', `${tag}-t`, 'SessionStart', { source: 'startup' });
  const r = await H.api('/api/runs', { flowId: 'specialist-review', bindings: { implementer: ids.I, correctness: ids.C, tests: ids.T }, params: { task: 'Make saves durable', testCommand: 'true', ...params } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { run: r.body, ...ids };
}
const turn = async (H, sid, text, prompt = 'go') => {
  const [agent, id] = sid.split(':');
  const r = await H.hook(agent, id, 'UserPromptSubmit', { prompt });
  await H.hook(agent, id, 'Stop', { last_assistant_message: text });
  return ctxOf(r);
};
/** The implementer commits and ends its turn; resolves once both reviewers of the next round have their prompt queued. */
async function implement(H, s, text, { round = 1 } = {}) {
  const sha = commit(H, text);
  await turn(H, s.I, text);
  const st = await H.until((x) => kids(x, s.run.id).filter((k) => k.specialist?.round === round).length >= 2 && pendingOf(x, s.C) > 0 && pendingOf(x, s.T) > 0);
  assert.equal(runOf(st, s.run.id).step, 'reviews', H.log());
  return sha;
}

test('the built-in flow validates; malformed specialist definitions are refused', () => {
  assert.deepEqual(validateFlow(FLOW), []);
  const bad = (patch) => specialistErrors({ ...FLOW, ...patch });
  assert.match(bad({ specialists: { reviewers: [] } }).join(), /1–6 reviewers/);
  assert.match(bad({ specialists: { reviewers: [{ role: 'nobody', question: 'Q?' }] } }).join(), /unknown role nobody/);
  assert.match(bad({ specialists: { reviewers: [{ role: 'implementer', question: 'Q?' }] } }).join(), /cannot review its own commit/);
  assert.match(bad({ specialists: { reviewers: [{ role: 'tests', question: 'Q?' }, { role: 'tests', question: 'Q?' }] } }).join(), /listed twice/);
  assert.match(bad({ specialists: { reviewers: [{ role: 'tests' }] } }).join(), /question required/);
  assert.match(bad({ git: undefined }).join(), /git \{ mode: "implementation"/);
  assert.match(bad({ steps: FLOW.steps.filter((st) => st.id !== 'review-human') }).join(), /review-human/);
  assert.match(validateFlow({ ...FLOW, specialists: undefined }).join(), /parallel steps need a comparison, collaboration or specialists flow/);
});

test('classify: only a valid review of the assigned commit completes a reviewer', () => {
  const sha = 'a'.repeat(40);
  const done = (value, extra = {}) => ({ id: 'k1', status: 'done', outcome: 'done', step: 'done', createdAt: 1, bindings: { reviewer: 'codex:x' }, specialist: { attempt: 1 }, artifacts: { reviews: [{ step: 'review', revisionId: 'rev1', value }] }, ...extra });
  assert.equal(classify(done(review('approve', [], sha)), sha).status, 'valid');
  assert.equal(classify(done(review('approve', [], sha.slice(0, 9))), sha).status, 'valid', 'an unambiguous prefix of the assigned commit is that commit');
  assert.equal(classify(done(review('approve', [], 'b'.repeat(40))), sha).status, 'wrong-commit');
  assert.equal(classify(done(review('approve', [])), sha).status, 'wrong-commit', 'a review that does not say what it reviewed is not about the assigned commit');
  assert.equal(classify(done(review('approve', [], 'aaaaaa')), sha).status, 'wrong-commit', 'fewer than 7 characters identify nothing');
  assert.equal(classify(done(review('blocked', [item('B1', 'blocker', 'Cannot read the branch')], sha)), sha).status, 'blocked');
  assert.equal(classify({ id: 'k2', status: 'running', createdAt: 1 }, sha).status, 'pending');
  assert.equal(classify({ id: 'k2', status: 'stopped', outcome: 'stopped', createdAt: 1, history: [] }, sha, { timedOutAt: 5 }).status, 'timed-out');
  assert.equal(classify({ id: 'k2', status: 'done', outcome: 'failed', step: 'invalid', createdAt: 1 }, sha).status, 'invalid');
  assert.equal(classify({ id: 'k2', status: 'failed', outcome: 'failed', step: 'review', createdAt: 1, history: [{ event: 'failed', note: 'session gone' }] }, sha).status, 'failed');
  assert.equal(classify(done(review('approve', [], sha), { artifacts: { reviews: [] } }), sha).status, 'invalid');
  assert.equal(classify(null, sha).status, 'missing');
  assert.equal(classify(null, sha, { startError: 'already in run x' }).status, 'failed');
});

test('consolidate keeps every finding with its reviewer, never merges, and never approves an incomplete round', () => {
  const sha = 'c'.repeat(40);
  const valid = (role, label, verdict, items) => ({ role, label, prefix: role, status: 'valid', verdict, items: items.length, runId: `run-${role}`, artifactId: `rev-${role}`, reviewedCommit: sha, review: review(verdict, items, sha) });
  const same = item('F1', 'major', 'Repeated dispatch');
  const two = consolidate([valid('correctness', 'Correctness', 'changes_requested', [same]), valid('tests', 'Tests', 'changes_requested', [{ ...same, kind: 'missing-test', title: 'Restart not asserted' }])], { round: 1, commit: sha });
  assert.equal(two.complete, true);
  assert.deepEqual(two.review.items.map((it) => it.id), ['correctness.F1', 'tests.F1'], 'two reports on the same line stay two findings');
  assert.deepEqual(two.sources['tests.F1'], { role: 'tests', label: 'Tests', itemId: 'F1', runId: 'run-tests', artifactId: 'rev-tests', sessionId: null, reviewedCommit: sha, verdict: 'changes_requested' });
  assert.equal(two.review.verdict, 'changes_requested');
  const clean = consolidate([valid('correctness', 'C', 'approve', []), valid('tests', 'T', 'approve', [])], { round: 2, commit: sha });
  assert.equal(clean.review.verdict, 'approve');
  for (const bad of ['timed-out', 'invalid', 'failed', 'missing', 'pending', 'blocked']) {
    const r = consolidate([valid('correctness', 'C', 'approve', []), { role: 'tests', label: 'T', status: bad }], { round: 1, commit: sha });
    assert.equal(r.complete, false, bad);
    assert.notEqual(r.review.verdict, 'approve', `${bad} must never consolidate to approve`);
  }
  const wrong = consolidate([valid('correctness', 'C', 'approve', []), { ...valid('tests', 'T', 'changes_requested', [item('X1', 'major', 'About other code')]), status: 'wrong-commit' }], { round: 1, commit: sha });
  assert.equal(wrong.review.items.length, 0, 'findings about another commit are not offered');
  const long = consolidate([valid('correctness', 'C', 'changes_requested', [item('a-very-long-reviewer-item-id-1', 'minor', 'Long id')])], { round: 1, commit: sha });
  assert.match(long.review.items[0].id, /^correctness\.1$/);
  const text = feedbackText({ items: [two.review.items[0], { ...item('O1', 'minor', 'Owner extra'), id: 'owner.1' }] }, two.sources);
  assert.match(text, /## Correctness\n- \[major\] correctness\.F1: Repeated dispatch \(src\/a\.js:5-9\) — reviewer item F1/);
  assert.match(text, /## Added by the owner\n- \[minor\] owner\.1: Owner extra/);
});

test('reviews start only after the tests pass; failures return to the implementer alone', async (t) => {
  const H = await startHub(); t.after(cleanup(H));
  const s = await setup(H, 'tf', { testCommand: 'test -f ok.txt' });
  commit(H, 'first attempt');
  await H.hook('claude', 'tf-i', 'UserPromptSubmit', { prompt: 'go' });
  const stop = await H.hook('claude', 'tf-i', 'Stop', { last_assistant_message: 'implemented, tests not run' });
  const inline = stop.body.decision === 'block' ? stop.body.reason : '';
  let st = await H.until((x) => runOf(x, s.run.id)?.visits?.implement === 2 && (inline || pendingOf(x, s.I) > 0));
  assert.equal(Number(!!inline) + pendingOf(st, s.I), 1, 'exactly one repair, inline or pending');
  assert.equal(runOf(st, s.run.id).step, 'implement', H.log());
  assert.equal(kids(st, s.run.id).length, 0, 'no reviewer is asked about a commit whose tests failed');
  assert.equal(pendingOf(st, s.C) + pendingOf(st, s.T), 0);
  const repair = inline || ctxOf(await H.hook('claude', 'tf-i', 'UserPromptSubmit', { prompt: 'fix' }));
  assert.match(repair, /automated tests failed/); assert.match(repair, /test -f ok\.txt/); assert.match(repair, /exit 1/);
  const archive = (await H.api('/api/sessions/claude:tf-i/messages')).body.items;
  assert.equal(archive.filter(m => m.direction === 'in' && m.text.includes('automated tests failed')).length, 1);
  fs.writeFileSync(path.join(H.repo, 'ok.txt'), 'ok');
  git(H.repo, 'add', 'ok.txt');
  const sha = commit(H, 'repaired');
  await H.hook('claude', s.I.split(':')[1], 'Stop', { last_assistant_message: 'repaired; tests pass' });
  st = await H.until((x) => kids(x, s.run.id).length === 2 && pendingOf(x, s.C) > 0 && pendingOf(x, s.T) > 0);
  assert.deepEqual(kids(st, s.run.id).map((k) => k.git.commit), [sha, sha], 'every reviewer gets the tested commit');
  const parent = runOf(st, s.run.id);
  assert.equal(parent.specialists.commit, sha);
  assert.ok(parent.lastChecks.some((c) => c.label === 'Tests pass' && c.pass === true && c.commit === sha), 'the reviewed commit is the one the tests passed on');
});

test('two reviewers in parallel, one consolidated decision, one handoff; stale drafts and repeated submissions are refused', async (t) => {
  const H = await startHub(); t.after(cleanup(H));
  const s = await setup(H, 'pp');
  const sha = await implement(H, s, 'saves are durable now');
  let st = (await H.api('/api/state')).body;
  const children = kids(st, s.run.id);
  assert.deepEqual(children.map((k) => k.parentRole).sort(), ['correctness', 'tests']);
  assert.ok(children.every((k) => k.status === 'running' && k.git.commit === sha && k.git.cwd === children[0].git.cwd && k.git.branch === children[0].git.branch && k.git.base === children[0].git.base), 'one handoff: folder, branch, base and commit');
  // each reviewer sees its own question, the same commit and the implementer's report; neither sees the other's review
  const cPrompt = await H.hook('codex', s.C.split(':')[1], 'UserPromptSubmit', { prompt: 'c' });
  const tPrompt = await H.hook('codex', s.T.split(':')[1], 'UserPromptSubmit', { prompt: 't' });
  for (const [ctx, mine, theirs] of [[ctxOf(cPrompt), /lose work, corrupt state/, /pass the test suite/], [ctxOf(tPrompt), /pass the test suite/, /lose work, corrupt state/]]) {
    assert.match(ctx, mine); assert.doesNotMatch(ctx, theirs);
    assert.ok(ctx.includes(sha), 'the prompt names the assigned commit'); assert.match(ctx, /saves are durable now/); assert.match(ctx, /Tests pass: PASS/);
    assert.match(ctx, /Do not edit, stage, commit or push anything/);
  }
  await H.hook('codex', s.C.split(':')[1], 'Stop', { last_assistant_message: block(review('changes_requested', [item('F1', 'major', 'Lost update on retry')], sha)) });
  st = await H.until((x) => kids(x, s.run.id).find((k) => k.parentRole === 'correctness')?.status === 'done');
  assert.equal(runOf(st, s.run.id).step, 'reviews', 'one review is not a decision');
  assert.equal(runOf(st, s.run.id).status, 'running');
  await H.hook('codex', s.T.split(':')[1], 'Stop', { last_assistant_message: block(review('changes_requested', [item('F1', 'major', 'No restart assertion', 'missing-test'), item('F2', 'nit', 'Weak equality check', 'missing-test')], sha)) });
  st = await H.until((x) => runOf(x, s.run.id)?.status === 'paused');
  const R = runOf(st, s.run.id); const g = R.gate;
  assert.equal(g.kind, 'specialists'); assert.equal(R.step, 'review-human'); assert.equal(g.complete, true); assert.equal(g.round, 1); assert.equal(g.commit, sha);
  assert.deepEqual(g.review.items.map((it) => it.id), ['correctness.F1', 'tests.F1', 'tests.F2']);
  assert.deepEqual(g.reviewers.map((r) => [r.role, r.status, r.items]), [['correctness', 'valid', 1], ['tests', 'valid', 2]]);
  assert.equal(g.sources['tests.F1'].itemId, 'F1'); assert.equal(g.sources['tests.F1'].label, 'Test coverage reviewer');
  assert.equal(g.sources['correctness.F1'].runId, children.find((k) => k.parentRole === 'correctness').id);
  assert.ok(g.sources['correctness.F1'].artifactId, 'every finding points at the stored review it came from');
  assert.equal(R.specialists.reviewers.length, 2);
  assert.ok(st.alerts.some((a) => a.key === `gate:${s.run.id}:${g.since}`));
  assert.equal(pendingOf(st, s.I), 0, 'nothing reaches the implementer while the owner decides');
  // the owner's draft is at revision 1 in another tab: a decision made on an older revision is refused
  const saved = await H.api(`/api/runs/${s.run.id}/review-draft`, { key: `gate:${g.since}`, rev: 0, data: { v: 1, note: 'from another tab' } }, 'PUT');
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const edited = { ...g.review, items: [g.review.items[0], { ...g.review.items[1], title: 'Restart is not asserted after a crash' }, { ...g.review.items[2], dropped: true }] };
  const decision = { action: 'pass', review: edited, note: 'F2 can wait', since: g.since, round: g.round, commit: g.commit };
  const staleDraft = await H.api(`/api/runs/${s.run.id}/gate`, { ...decision, draftRev: 0 });
  assert.equal(staleDraft.status, 409); assert.equal(staleDraft.body.code, 'draft_stale');
  assert.equal((await H.api(`/api/runs/${s.run.id}/gate`, { ...decision, draftRev: 1, since: g.since - 1 })).body.code, 'stale_decision');
  assert.equal((await H.api(`/api/runs/${s.run.id}/gate`, { ...decision, draftRev: 1, commit: 'f'.repeat(40) })).status, 409);
  const allDropped = await H.api(`/api/runs/${s.run.id}/gate`, { ...decision, draftRev: 1, review: { ...g.review, items: g.review.items.map((it) => ({ ...it, dropped: true })) } });
  assert.equal(allDropped.status, 409); assert.equal(allDropped.body.code, 'no_findings', 'dropping every finding needs an explicit approval or return');
  // two tabs submit the same decision at once: exactly one acts
  const [a, b] = await Promise.all([H.api(`/api/runs/${s.run.id}/gate`, { ...decision, draftRev: 1 }), H.api(`/api/runs/${s.run.id}/gate`, { ...decision, draftRev: 1 })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.body, b.body]));
  const ok = a.status === 200 ? a : b;
  assert.equal(ok.body.step, 'implement'); assert.equal(ok.body.status, 'running');
  assert.equal((await H.api(`/api/runs/${s.run.id}/gate`, { ...decision, draftRev: 1 })).status, 409, 'the same decision again is refused');
  st = await H.until((x) => pendingOf(x, s.I) > 0);
  assert.equal(pendingOf(st, s.I), 1, 'one handoff to the implementer');
  const handoff = ctxOf(await H.hook('claude', s.I.split(':')[1], 'UserPromptSubmit', { prompt: 'round 2' }));
  assert.match(handoff, /## Correctness reviewer\n- \[major\] correctness\.F1: Lost update on retry/);
  assert.match(handoff, /## Test coverage reviewer\n- \[major\] tests\.F1: Restart is not asserted after a crash/);
  assert.doesNotMatch(handoff, /Weak equality check/); assert.match(handoff, /F2 can wait/);
  st = (await H.api('/api/state')).body;
  const decided = runOf(st, s.run.id);
  assert.equal(decided.specialists.decisions.length, 1);
  assert.deepEqual({ ...decided.specialists.decisions[0], at: 0 }, { verification: { status: 'passed', command: 'true', detail: '' }, round: 1, commit: sha, since: g.since, draftRev: 1, action: 'pass', at: 0, note: 'F2 can wait', kept: 2, dropped: 1, added: 0 });
  const arts = (await H.api(`/api/runs/${s.run.id}/artifacts`)).body.items;
  const owner = arts.find((x) => x.source === 'owner');
  assert.ok(owner && owner.parentId === g.artifactId, 'the owner\'s set is a revision of the gathered review');
  assert.equal(owner.audit.items['tests.F2'], 'dropped'); assert.equal(owner.audit.items['tests.F1'], 'changed');
  // round 2: a new commit, every reviewer again, the accepted findings as context; a clean round finishes
  const sha2 = commit(H, 'fixed both findings');
  await H.hook('claude', s.I.split(':')[1], 'Stop', { last_assistant_message: 'fixed both findings' });
  st = await H.until((x) => kids(x, s.run.id).filter((k) => k.specialist?.round === 2).length === 2 && pendingOf(x, s.C) > 0 && pendingOf(x, s.T) > 0);
  const c2 = ctxOf(await H.hook('codex', s.C.split(':')[1], 'UserPromptSubmit', { prompt: 'c2' }));
  assert.ok(c2.includes(sha2)); assert.match(c2, /accepted in the previous round[\s\S]*Lost update on retry/);
  await H.hook('codex', s.T.split(':')[1], 'UserPromptSubmit', { prompt: 't2' });
  await H.hook('codex', s.C.split(':')[1], 'Stop', { last_assistant_message: block(review('approve', [], sha2)) });
  await H.hook('codex', s.T.split(':')[1], 'Stop', { last_assistant_message: block(review('approve', [], sha2)) });
  st = await H.until((x) => runOf(x, s.run.id)?.status === 'done');
  assert.equal(runOf(st, s.run.id).outcome, 'approved', H.log());
  assert.ok(kids(st, s.run.id).every((k) => k.status === 'done'));
  const posts = runOf(st, s.run.id).history.filter((h) => /gh pr|github/i.test(h.note || ''));
  assert.equal(posts.length, 0, 'nothing posts anywhere');
});

test('a wrong commit is corrected once; incomplete reviews never approve; a retry asks only the affected reviewer and keeps the valid review', async (t) => {
  const H = await startHub(); t.after(cleanup(H));
  const s = await setup(H, 'wc');
  const sha = await implement(H, s, 'change');
  await H.hook('codex', s.C.split(':')[1], 'UserPromptSubmit', { prompt: 'c' });
  await H.hook('codex', s.T.split(':')[1], 'UserPromptSubmit', { prompt: 't' });
  await H.hook('codex', s.C.split(':')[1], 'Stop', { last_assistant_message: block(review('approve', [], sha)) });
  const other = 'b'.repeat(40);
  await H.hook('codex', s.T.split(':')[1], 'Stop', { last_assistant_message: block(review('approve', [], other)) });
  let st = await H.until((x) => kids(x, s.run.id).filter((k) => k.parentRole === 'tests').length === 2 && pendingOf(x, s.T) > 0);
  const correctness = kids(st, s.run.id).find((k) => k.parentRole === 'correctness');
  assert.equal(runOf(st, s.run.id).step, 'reviews', 'a wrong-commit review does not finish the round');
  assert.equal(pendingOf(st, s.C), 0, 'the valid reviewer is not asked again');
  const again = ctxOf(await H.hook('codex', s.T.split(':')[1], 'UserPromptSubmit', { prompt: 't-again' }));
  assert.match(again, /Why you are asked again/); assert.ok(again.includes(other.slice(0, 12)) && again.includes(sha));
  await H.hook('codex', s.T.split(':')[1], 'Stop', { last_assistant_message: block(review('approve', [], other)) });
  st = await H.until((x) => runOf(x, s.run.id)?.status === 'paused');
  let g = runOf(st, s.run.id).gate;
  assert.equal(g.complete, false); assert.notEqual(g.review.verdict, 'approve');
  assert.deepEqual(g.reviewers.map((r) => r.status), ['valid', 'wrong-commit']);
  const approve = await H.api(`/api/runs/${s.run.id}/gate`, { action: 'approve', since: g.since });
  assert.equal(approve.status, 409); assert.equal(approve.body.code, 'review_incomplete');
  assert.equal((await H.api(`/api/runs/${s.run.id}/gate`, { action: 'retry', roles: ['correctness'], since: g.since })).body.code, 'review_kept');
  assert.equal((await H.api(`/api/runs/${s.run.id}/advance`, { stepId: 'finish' })).status, 409, 'the review stage is not skipped by hand');
  const retry = await H.api(`/api/runs/${s.run.id}/gate`, { action: 'retry', since: g.since, note: 'Review the assigned commit.' });
  assert.equal(retry.status, 200, JSON.stringify(retry.body)); assert.equal(retry.body.step, 'reviews');
  st = await H.until((x) => pendingOf(x, s.T) > 0);
  assert.equal(kids(st, s.run.id).filter((k) => k.parentRole === 'tests').length, 3);
  assert.equal(kids(st, s.run.id).filter((k) => k.parentRole === 'correctness').length, 1, 'the valid review is kept, not repeated');
  assert.equal(pendingOf(st, s.C), 0);
  const retried = ctxOf(await H.hook('codex', s.T.split(':')[1], 'UserPromptSubmit', { prompt: 't3' }));
  assert.match(retried, /Owner note: Review the assigned commit\./);
  // an unstructured answer gets a format correction inside the reviewer's own run
  const plain = await H.hook('codex', s.T.split(':')[1], 'Stop', { last_assistant_message: 'Looks fine to me.' });
  // The correction goes to the same session: handed over at this Stop (blocking feedback) or queued for its next prompt.
  let fmt = plain.body?.decision === 'block' ? String(plain.body.reason || '') : '';
  if (!fmt) { await H.until((x) => pendingOf(x, s.T) > 0); fmt = ctxOf(await H.hook('codex', s.T.split(':')[1], 'UserPromptSubmit', { prompt: 't4' })); }
  st = (await H.api('/api/state')).body;
  assert.match(fmt, /did not pass the format check/); assert.ok(fmt.includes(sha));
  assert.equal(pendingOf(st, s.C), 0);
  await H.hook('codex', s.T.split(':')[1], 'Stop', { last_assistant_message: block(review('approve', [], sha)) });
  st = await H.until((x) => runOf(x, s.run.id)?.status === 'done');
  const done = runOf(st, s.run.id);
  assert.equal(done.outcome, 'approved', H.log());
  assert.equal(kids(st, s.run.id).find((k) => k.parentRole === 'correctness').id, correctness.id);
  assert.deepEqual(done.specialists.decisions.map((d) => [d.action, d.roles]), [['retry', ['tests']]]);
});

test('a timed-out reviewer blocks the round even with humanReview off; stopping the run stops the reviewers', async (t) => {
  const H = await startHub(); t.after(cleanup(H));
  const s = await setup(H, 'to', { humanReview: 'off', reviewTimeoutMin: 0.02 });
  const sha = await implement(H, s, 'change');
  await H.hook('codex', s.C.split(':')[1], 'UserPromptSubmit', { prompt: 'c' });
  await H.hook('codex', s.C.split(':')[1], 'Stop', { last_assistant_message: block(review('approve', [], sha)) });
  const pending = runOf((await H.api('/api/state')).body, s.run.id);
  assert.equal(pending.specialists.reviewers[1].deliveredAt, null);
  await H.hook('codex', s.T.split(':')[1], 'UserPromptSubmit', { prompt: 't' });
  const st = await H.until((x) => runOf(x, s.run.id)?.status === 'paused', 15000);
  const R = runOf(st, s.run.id);
  assert.equal(R.status, 'paused', H.log());
  assert.equal(R.gate.artifactId, null, 'an incomplete round with no findings has no review artifact');
  assert.deepEqual(R.gate.reviewers.map((r) => r.status), ['valid', 'timed-out']);
  assert.equal(R.gate.complete, false);
  assert.ok(R.history.some((h) => h.event === 'reviewer-timed-out' && h.role === 'tests'));
  assert.equal(kids(st, s.run.id).find((k) => k.parentRole === 'tests').status, 'stopped');
  assert.equal((await H.api(`/api/runs/${s.run.id}/gate`, { action: 'approve', since: R.gate.since })).body.code, 'review_incomplete');
  assert.equal((await H.api(`/api/runs/${s.run.id}/gate`, { action: 'pass', since: R.gate.since })).body.code, 'no_findings');
  const retry = await H.api(`/api/runs/${s.run.id}/gate`, { action: 'retry', since: R.gate.since });
  assert.equal(retry.status, 200);
  await H.until((x) => kids(x, s.run.id).filter((k) => k.parentRole === 'tests').length === 2);
  const stopped = await H.api(`/api/runs/${s.run.id}/stop`, {});
  assert.equal(stopped.body.status, 'stopped');
  const after = (await H.api('/api/state')).body;
  assert.ok(kids(after, s.run.id).every((k) => !['starting', 'running', 'paused'].includes(k.status)));
});

test('humanReview off sends every valid finding in one handoff without pausing; return needs a note', async (t) => {
  const H = await startHub(); t.after(cleanup(H));
  const s = await setup(H, 'off', { humanReview: 'off' });
  const sha = await implement(H, s, 'change');
  await H.hook('codex', s.C.split(':')[1], 'UserPromptSubmit', { prompt: 'c' });
  await H.hook('codex', s.T.split(':')[1], 'UserPromptSubmit', { prompt: 't' });
  await H.hook('codex', s.C.split(':')[1], 'Stop', { last_assistant_message: block(review('changes_requested', [item('F1', 'major', 'Lost update')], sha)) });
  await H.hook('codex', s.T.split(':')[1], 'Stop', { last_assistant_message: block(review('approve', [item('N1', 'nit', 'Name the helper', 'clarity')], sha)) });
  let st = await H.until((x) => runOf(x, s.run.id)?.step === 'implement' && pendingOf(x, s.I) > 0);
  assert.ok(!runOf(st, s.run.id).history.some((h) => h.event === 'paused'));
  assert.equal(pendingOf(st, s.I), 1);
  const ctx = ctxOf(await H.hook('claude', s.I.split(':')[1], 'UserPromptSubmit', { prompt: 'r2' }));
  assert.match(ctx, /correctness\.F1: Lost update/); assert.match(ctx, /tests\.N1: Name the helper/);
  // round 2 with the owner pausing: return without a note is refused, with a note it reaches the implementer alone
  const sha2 = commit(H, 'second');
  await H.hook('claude', s.I.split(':')[1], 'Stop', { last_assistant_message: 'second' });
  st = await H.until((x) => kids(x, s.run.id).filter((k) => k.specialist?.round === 2).length === 2 && pendingOf(x, s.C) > 0 && pendingOf(x, s.T) > 0);
  await H.hook('codex', s.C.split(':')[1], 'UserPromptSubmit', { prompt: 'c2' });
  await H.hook('codex', s.T.split(':')[1], 'UserPromptSubmit', { prompt: 't2' });
  await H.hook('codex', s.C.split(':')[1], 'Stop', { last_assistant_message: block(review('blocked', [item('B1', 'blocker', 'Cannot build the branch')], sha2)) });
  await H.hook('codex', s.T.split(':')[1], 'Stop', { last_assistant_message: block(review('approve', [], sha2)) });
  st = await H.until((x) => runOf(x, s.run.id)?.status === 'paused');
  const g = runOf(st, s.run.id).gate;
  assert.deepEqual(g.reviewers.map((r) => r.status), ['blocked', 'valid'], 'a blocked review pauses even with humanReview off');
  assert.equal((await H.api(`/api/runs/${s.run.id}/gate`, { action: 'return', since: g.since })).body.code, 'note_required');
  const back = await H.api(`/api/runs/${s.run.id}/gate`, { action: 'return', since: g.since, note: 'The build needs the new env var.' });
  assert.equal(back.status, 200); assert.equal(back.body.step, 'implement');
  st = await H.until((x) => pendingOf(x, s.I) > 0);
  const returned = ctxOf(await H.hook('claude', s.I.split(':')[1], 'UserPromptSubmit', { prompt: 'r3' }));
  assert.match(returned, /returned the work to you without accepting any findings/); assert.match(returned, /The build needs the new env var\./);
  assert.doesNotMatch(returned, /Cannot build the branch/);
});

test('the review-round limit ends the run as blocked, never approved', async (t) => {
  const H = await startHub(); t.after(cleanup(H));
  const s = await setup(H, 'mx', { maxRounds: 1, humanReview: 'off' });
  const sha = await implement(H, s, 'change');
  for (const sid of [s.C, s.T]) await H.hook('codex', sid.split(':')[1], 'UserPromptSubmit', { prompt: 'r' });
  await H.hook('codex', s.C.split(':')[1], 'Stop', { last_assistant_message: block(review('changes_requested', [item('F1', 'major', 'Bug')], sha)) });
  await H.hook('codex', s.T.split(':')[1], 'Stop', { last_assistant_message: block(review('approve', [], sha)) });
  await H.until((x) => pendingOf(x, s.I) > 0);
  await H.hook('claude', s.I.split(':')[1], 'UserPromptSubmit', { prompt: 'fix' });
  commit(H, 'fix');
  await H.hook('claude', s.I.split(':')[1], 'Stop', { last_assistant_message: 'fixed' });
  const st = await H.until((x) => runOf(x, s.run.id)?.status === 'done');
  assert.equal(runOf(st, s.run.id).outcome, 'failed', H.log());
  assert.equal(kids(st, s.run.id).length, 2, 'no reviewer is asked beyond the round limit');
});

test('a hub restart during the reviews keeps every reviewer run and starts no duplicate', async (t) => {
  let H = await startHub(); const home = H.tmp;
  t.after(async () => { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  const s = await setup(H, 'rs');
  const sha = await implement(H, s, 'change');
  await H.hook('codex', s.C.split(':')[1], 'UserPromptSubmit', { prompt: 'c' });
  await H.hook('codex', s.C.split(':')[1], 'Stop', { last_assistant_message: block(review('changes_requested', [item('F1', 'major', 'Bug')], sha)) });
  let st = await H.until((x) => kids(x, s.run.id).find((k) => k.parentRole === 'correctness')?.status === 'done');
  const ids = kids(st, s.run.id).map((k) => k.id).sort();
  await H.stop(); H = await startHub({ home });
  await H.hook('codex', s.T.split(':')[1], 'UserPromptSubmit', { prompt: 't' });
  await H.hook('codex', s.T.split(':')[1], 'Stop', { last_assistant_message: block(review('approve', [], sha)) });
  st = await H.until((x) => runOf(x, s.run.id)?.status === 'paused', 15000);
  assert.equal(runOf(st, s.run.id).status, 'paused', H.log());
  assert.deepEqual(kids(st, s.run.id).map((k) => k.id).sort(), ids);
  assert.deepEqual(runOf(st, s.run.id).gate.review.items.map((it) => it.id), ['correctness.F1']);
});

test('runs refuse shared sessions and MCP handoffs before anything starts', async (t) => {
  const H = await startHub(); t.after(cleanup(H));
  for (const id of ['x-i', 'x-c']) await H.hook('claude', id, 'SessionStart', { source: 'startup' });
  const shared = await H.api('/api/runs', { flowId: 'specialist-review', bindings: { implementer: 'claude:x-i', correctness: 'claude:x-c', tests: 'claude:x-c' }, params: { task: 'T' } });
  assert.equal(shared.status, 400); assert.match(shared.body.error, /different session/);
  const mcp = await H.api('/api/runs', { flowId: 'specialist-review', bindings: { implementer: 'claude:x-i', correctness: 'claude:x-c', tests: 'claude:x-i' }, params: { task: 'T' }, artifacts: 'mcp' });
  assert.equal(mcp.status, 400);
  assert.equal((await H.api('/api/state')).body.runs.length, 0);
});

test('a configured skipped check or a pass on another commit requires a decision even on clean reviews', async () => {
  const sha = 'a'.repeat(40);
  const check = { id: 'tests', commit: sha, context: { command: 'npm test' }, pass: true };
  assert.equal(verification([], sha).status, 'untested');
  assert.equal(verification([{ id: 'tests', skipped: true }], sha).status, 'untested');
  assert.equal(verification([check], sha).status, 'passed');
  const specialists = new Specialists({});
  specialists.results = () => ['correctness', 'tests'].map(role => ({ role, label: role, status: 'valid', verdict: 'approve', review: review('approve', [], sha) }));
  specialists.pause = () => 'pause';
  for (const bad of [{ ...check, skipped: true }, { ...check, commit: 'b'.repeat(40) }]) {
    const run = { params: { humanReview: 'off' }, specialists: { round: 1, commit: sha, checks: [bad] } };
    assert.equal(await specialists.gather(run, { id: 'review' }), 'pause');
    assert.equal(run.specialists.verification.status, 'not-run');
  }
});
