// The specialist review decision in a browser, on a disposable hub and Git fixture (startCodeHub's temp folder).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { startCodeHub } from '../code-fixture.mjs';

const available = fs.existsSync(chromium.executablePath());
const block = (o) => `Review follows.\n\`\`\`json\n${JSON.stringify(o)}\n\`\`\``;
const review = (verdict, items, reviewedCommit) => ({ schema: 'review.v1', subject: 'code', verdict, summary: 'Summary of this review.', items, notes: null, reviewedCommit });
const item = (id, severity, title, kind = 'bug') => ({ id, severity, kind, file: 'src/a.js', lines: [5, 9], step: null, title, detail: `Why ${title} matters.`, suggestion: 'Do this.' });
const ctxOf = (r) => r.body?.hookSpecificOutput?.additionalContext || '';

test('browser: one decision over two reviewers — grouped findings with their source, approval blocked by a wrong-commit review, retry of that reviewer alone, one handoff', { skip: !available }, async (t) => {
  const H = await startCodeHub();
  t.after(async () => { await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); });
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  for (const [agent, id] of [['claude', 'ui-i'], ['codex', 'ui-c'], ['codex', 'ui-t']]) await H.hook(agent, id, 'SessionStart', { source: 'startup' });
  const created = await H.api('/api/runs', { flowId: 'specialist-review', bindings: { implementer: 'claude:ui-i', correctness: 'codex:ui-c', tests: 'codex:ui-t' }, params: { task: 'Make saves durable', testCommand: 'true' } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.id;
  const pending = (st, sid) => st.sessions.find((s) => s.id === sid)?.pendingCount || 0;
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', 'durable saves'], { cwd: H.repo });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: H.repo, encoding: 'utf8' }).trim();
  await H.hook('claude', 'ui-i', 'UserPromptSubmit', { prompt: 'go' });
  await H.hook('claude', 'ui-i', 'Stop', { last_assistant_message: 'saves are durable now' });
  await H.until((x) => pending(x, 'codex:ui-c') > 0 && pending(x, 'codex:ui-t') > 0);

  // While the round runs: the commit under review, the test result recorded on it, and each reviewer's delivery.
  const page = await browser.newPage({ viewport: { width: 1360, height: 1000 }, colorScheme: 'light' });
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  const reviewerOf = (x, role) => x.runs.find((r) => r.id === id)?.specialists?.reviewers?.find((r) => r.role === role);
  let now = (await H.api('/api/state')).body;
  assert.deepEqual(['correctness', 'tests'].map((role) => [reviewerOf(now, role)?.status, reviewerOf(now, role)?.deliveredAt]), [['pending', null], ['pending', null]], 'queued prompts are not delivered yet');
  await page.goto(`${H.base}/#/runs/${id}`);
  const panel = page.locator('section.sr-panel');
  await panel.waitFor();
  assert.equal(await panel.locator('h3').innerText(), 'Specialist review · round 1');
  assert.match(await panel.innerText(), new RegExp(`Every reviewer checks commit ${sha.slice(0, 12)} independently and read-only\\. Reviewers have 30 min after delivery\\.`));
  assert.equal(await panel.locator('p.dim .mono').first().getAttribute('title'), sha, 'the full reviewed commit is one hover away');
  assert.match(await page.locator('.detail-desc').innerText(), new RegExp(`Review round 1 of ${sha.slice(0, 12)}: 0 of 2 reviews in\\.`));
  const ran = panel.locator('.sr-check');
  assert.equal(await ran.locator('.chip').innerText(), 'Tests passed');
  assert.match(await ran.locator('.chip').getAttribute('class'), /\bchip-done\b/);
  assert.equal(await ran.locator('code').innerText(), 'true', 'the command that passed on the reviewed commit');
  const live = panel.locator('.sr-reviewer');
  assert.equal(await live.count(), 2);
  for (const i of [0, 1]) { assert.match(await live.nth(i).innerText(), /Awaiting delivery/); assert.equal(await live.nth(i).getByRole('button').count(), 0); }
  // the correctness prompt is handed over; the test reviewer's is still queued
  await H.hook('codex', 'ui-c', 'UserPromptSubmit', { prompt: 'review' });
  now = await H.until((x) => reviewerOf(x, 'correctness')?.deliveredAt);
  assert.equal(reviewerOf(now, 'tests')?.deliveredAt, null);
  await page.reload();
  await panel.waitFor();
  assert.match(await live.nth(0).innerText(), /Correctness reviewer[\s\S]*Reviewing/);
  assert.doesNotMatch(await live.nth(0).innerText(), /Awaiting delivery/);
  assert.match(await live.nth(1).innerText(), /Test coverage reviewer[\s\S]*Awaiting delivery/);
  await H.hook('codex', 'ui-t', 'UserPromptSubmit', { prompt: 'review' });
  await H.hook('codex', 'ui-c', 'Stop', { last_assistant_message: block(review('changes_requested', [item('F1', 'major', 'Lost update on retry'), item('F2', 'nit', 'Unclear name', 'clarity')], sha)) });
  // the test reviewer answers about another commit twice: one automatic correction, then the round pauses incomplete
  for (let i = 0; i < 2; i++) {
    await H.hook('codex', 'ui-t', 'Stop', { last_assistant_message: block(review('approve', [], 'b'.repeat(40))) });
    if (!i) { await H.until((x) => pending(x, 'codex:ui-t') > 0); await H.hook('codex', 'ui-t', 'UserPromptSubmit', { prompt: 'again' }); }
  }
  await H.until((x) => x.runs.find((r) => r.id === id)?.status === 'paused');

  await page.reload();
  const gate = page.locator('section.sr-gate');
  await gate.waitFor();
  await gate.getByText('Approval is blocked', { exact: false }).waitFor();
  // the decision names the commit, the test evidence recorded on it, and what each reviewer actually reviewed
  assert.equal(await gate.locator('.sr-round-head .mono').first().getAttribute('title'), sha);
  const evidence = gate.locator('.sr-round .sr-check');
  assert.equal(await evidence.locator('.chip').innerText(), 'Tests passed');
  assert.equal(await evidence.locator('code').innerText(), 'true');
  const rows = gate.locator('.sr-round .sr-reviewer');
  assert.equal(await rows.count(), 2);
  assert.match(await rows.nth(0).innerText(), /Correctness reviewer[\s\S]*Complete/);
  assert.match(await rows.nth(0).locator('.sr-evidence').innerText(), new RegExp(`reviewed ${sha.slice(0, 12)}`));
  assert.match(await rows.nth(1).innerText(), /Test coverage reviewer[\s\S]*Wrong commit[\s\S]*the assigned commit is/);
  assert.match(await rows.nth(1).locator('.sr-evidence').innerText(), /reviewed b{12}/, 'the wrong commit is shown as reported, not as the assigned one');
  assert.equal(await rows.nth(0).getByRole('button').count(), 0, 'a valid review has no retry');
  const approve = gate.getByRole('button', { name: 'Approve commit' });
  await page.waitForFunction(() => document.querySelector('section.sr-gate button[data-act="sr-pass"]')?.disabled === false);
  assert.equal(await approve.isDisabled(), true);
  assert.match(await approve.getAttribute('title'), /Test coverage reviewer/);
  // findings under their reviewer, each with its source
  assert.deepEqual(await gate.locator('.sr-group > span:first-child').allInnerTexts(), ['Correctness reviewer']);
  const cards = gate.locator('.gate-item');
  assert.equal(await cards.count(), 2);
  assert.match(await cards.nth(0).locator('.sr-source').innerText(), /From Correctness reviewer · reviewer item F1/);
  assert.equal(await gate.getByRole('button', { name: 'Return to implementer' }).isDisabled(), true, 'returning needs a note');

  // retry only the test reviewer; the valid correctness review stays
  await rows.nth(1).getByRole('button', { name: 'Retry Test coverage reviewer' }).click();
  await H.until((x) => pending(x, 'codex:ui-t') > 0);
  let st = (await H.api('/api/state')).body;
  assert.equal(st.runs.filter((r) => r.parentRunId === id && r.parentRole === 'correctness').length, 1);
  assert.equal(pending(st, 'codex:ui-c'), 0);
  await page.locator('#run-tabpanel').waitFor();
  await page.getByText(/reviews in\. You decide once every reviewer/).waitFor();
  // the retried reviewer waits for delivery; the kept review stays complete, and the test evidence is unchanged
  await panel.locator('.sr-reviewer', { hasText: 'Test coverage reviewer' }).getByText('Awaiting delivery', { exact: true }).waitFor();
  assert.match(await panel.locator('.sr-reviewer', { hasText: 'Correctness reviewer' }).innerText(), /Complete/);
  assert.equal(await panel.locator('.sr-check .chip').innerText(), 'Tests passed');
  await H.hook('codex', 'ui-t', 'UserPromptSubmit', { prompt: 'retry' });
  await H.hook('codex', 'ui-t', 'Stop', { last_assistant_message: block(review('changes_requested', [item('T1', 'major', 'Restart not asserted', 'missing-test')], sha)) });
  await H.until((x) => x.runs.find((r) => r.id === id)?.status === 'paused' && x.runs.find((r) => r.id === id)?.gate?.complete);

  await gate.getByText('2 of 2 reviews valid', { exact: false }).waitFor();
  assert.equal(await gate.locator('.sr-round .sr-check .chip').innerText(), 'Tests passed');
  assert.deepEqual(await gate.locator('.sr-group > span:first-child').allInnerTexts(), ['Correctness reviewer', 'Test coverage reviewer']);
  await page.waitForFunction(() => document.querySelector('section.sr-gate button[data-act="sr-approve"]')?.disabled === false);
  // drop the nit, send the rest: exactly one message to the implementer, with only the kept findings
  const nit = gate.locator('.gate-item', { hasText: 'Unclear name' });
  await nit.getByRole('button', { name: 'Drop' }).click();
  await nit.getByText('Dropped', { exact: true }).waitFor();
  await gate.getByRole('button', { name: 'Send 2 findings → Implement' }).click();
  st = await H.until((x) => pending(x, 'claude:ui-i') > 0);
  assert.equal(pending(st, 'claude:ui-i'), 1);
  const handoff = ctxOf(await H.hook('claude', 'ui-i', 'UserPromptSubmit', { prompt: 'round 2' }));
  assert.match(handoff, /correctness\.F1: Lost update on retry/); assert.match(handoff, /tests\.T1: Restart not asserted/);
  assert.doesNotMatch(handoff, /Unclear name/);
  await page.getByText(/Specialist review · round 1/).waitFor();
  assert.deepEqual(errors, []);
});
