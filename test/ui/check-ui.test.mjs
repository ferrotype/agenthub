// Browser tests for check status on a real (isolated) hub: resolved failures read as history, unresolved ones can be
// retried on a finished run, and the check gate before a successful end needs an audited waiver or a pass.
// Skipped (not failed) when playwright-core or its cached Chromium is unavailable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sleep, startHub, makeRepo } from '../helpers.mjs';
import { runOf, openOf, checkAlerts, flow, SHELL, setup, answer, checksDone } from '../check-helpers.mjs';

let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { chromium = null; }
const available = !!(chromium && fs.existsSync(chromium.executablePath()));
const skipNote = available ? false : 'playwright-core or its Chromium build is not available';

let browser;
before(async () => { if (available) browser = await chromium.launch({ headless: true }); });
after(async () => { await Promise.race([browser?.close(), sleep(5000)]).catch(() => {}); });

async function withPage(base, route, fn) {
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  try { await page.goto(`${base}/${route}`); await page.waitForSelector('main#view'); await fn(page); } finally { await page.close().catch(() => {}); }
  assert.deepEqual(errors, [], 'no console/page errors');
}

test('two clients see automatic and manual checks while the agent is idle; stopping clears the activity', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub(); const pages = [];
  try {
    const cmd = 'while [ ! -f release.flag ]; do sleep 0.1; done';
    const f = flow('visible-checks', ['tests'], { tests: { type: 'shell', label: 'Tests pass', command: cmd, timeoutSec: 20 } });
    const { run, I, i } = await setup(H, f);
    for (let n = 0; n < 2; n++) { const page = await browser.newPage({ viewport: { width: 1400, height: 900 } }); pages.push(page); await page.goto(`${H.base}/#/runs/${run.id}`); await page.locator('#runtab-checks').click(); }
    await H.hook('claude', i, 'UserPromptSubmit', { prompt: 'implementation finished' });
    await H.hook('claude', i, 'Stop', { last_assistant_message: 'Implementation complete' });
    for (const page of pages) {
      await page.waitForFunction(() => document.querySelector('.detail-desc')?.textContent.includes('Running tests'));
      assert.match(await page.locator('.chk-active').innerText(), /Running tests/);
      assert.match(await page.locator('.run-item, .ritem').first().innerText().catch(() => page.locator('.runs-list').innerText()), /Running tests/);
      assert.equal(await page.locator('.rstrip-state').filter({ hasText: 'its turn' }).count(), 0);
    }
    const running = runOf((await H.api('/api/state')).body, run.id);
    assert.equal(running.step, 'implement'); assert.equal(running.checkActivity.command, cmd); assert.equal(running.execution.state, 'completed');
    fs.writeFileSync(path.join(H.tmp, 'release.flag'), 'done');
    await H.until(s => runOf(s, run.id)?.step === 'review');
    for (const page of pages) await page.waitForFunction(() => !document.querySelector('.chk-active'));
    fs.unlinkSync(path.join(H.tmp, 'release.flag'));
    const retry = H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement' });
    for (const page of pages) await page.waitForFunction(() => !!document.querySelector('.chk-active'));
    await H.api(`/api/runs/${run.id}/stop`, {});
    await retry;
    for (const page of pages) await page.waitForFunction(() => !document.querySelector('.chk-active'));
    assert.equal(runOf((await H.api('/api/state')).body, run.id).checkActivity, null);
  } finally { for (const page of pages) await page.close(); await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); }
});

test('a failure that passed later is history, not a warning; the overview lists its alert as resolved', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub();
  try {
    const { run, I, R } = await setup(H, flow('cu-a', ['tests'], SHELL));
    await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    fs.writeFileSync(path.join(H.tmp, 'pass.flag'), '');
    await answer(H, run.id, R, 'review', 'CHANGES REQUESTED', (x) => x.step === 'fix');
    const r = await answer(H, run.id, I, 'fix', 'fixed', checksDone(2));
    assert.equal(openOf(r).length, 0);
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      await page.locator('.run-detail .detail-title').waitFor();
      assert.equal(await page.locator('.run-alerts .ralert', { hasText: 'Tests pass' }).count(), 0, 'no active warning');
      assert.equal(await page.locator('#runtab-checks .count-hot').count(), 0, 'no failed-check badge');
      await page.locator('#runtab-checks').click();
      assert.match(await page.locator('.chk-now').innerText(), /No failed check is unresolved/);
      // A round is picked by its step name (an expanded round's text mentions other steps, e.g. "passed again on fix").
      const roundOf = (step) => page.locator('.checkround').filter({ has: page.locator('.checkround-btn .strong', { hasText: new RegExp(`^${step}$`) }) });
      const impl = roundOf('implement');
      assert.match(await impl.innerText(), /1 failed earlier, resolved/, 'the round is summarized while collapsed');
      await impl.locator('.checkround-btn').click();
      assert.match(await impl.locator('.cres-resolved').innerText(), /failed earlier[\s\S]*resolved: passed again on fix/);
      const fix = roundOf('fix');
      await fix.locator('.checkround-btn').click();
      assert.match(await fix.locator('.cres-pass').innerText(), /passed/);
      assert.equal(await page.locator('.run-checks').getByRole('button', { name: /^Retry$/ }).count(), 0, 'history offers no Retry');
      await page.goto(`${H.base}/#/overview`);
      await page.locator('.attn').waitFor();
      // The run can also have resolved delivery alerts. Check the same alert in both lists.
      const check = { hasText: `Check "Tests pass" failed in run ${run.id}` };
      assert.equal(await page.locator('.attn-list:not(.attn-acked) .attn-item', check).count(), 0, 'not in Needs you');
      await page.getByRole('button', { name: /Show acknowledged and resolved/ }).click();
      assert.match(await page.locator('.attn-acked .attn-item', check).innerText(), /Resolved: the check passed again on fix/);
    });
  } finally { await H.stop(); }
});

test('a finished run keeps its unresolved failure visible; Retry on that step records a pass without reopening the run', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub();
  try {
    const { run, I } = await setup(H, flow('cu-b', ['tests'], SHELL));
    await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    await H.api(`/api/runs/${run.id}/stop`, {});
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      const alert = page.locator('.run-alerts .ralert', { hasText: 'Tests pass' });
      await alert.waitFor();
      assert.match(await alert.innerText(), /failed on implement[\s\S]*unresolved/);
      assert.match(await page.locator('#runtab-checks .count-hot').innerText(), /1/);
      fs.writeFileSync(path.join(H.tmp, 'pass.flag'), '');
      await alert.getByRole('button', { name: 'Retry' }).click();
      await page.locator('.toast', { hasText: 'Passed: 1 failure resolved.' }).waitFor();
      await page.locator('.run-alerts .ralert', { hasText: 'Tests pass' }).waitFor({ state: 'detached' });
      assert.match(await page.locator('.detail-desc').innerText(), /Ended at/);
    });
    const st = (await H.api('/api/state')).body;
    assert.equal(runOf(st, run.id).status, 'stopped');
    assert.ok(checkAlerts(st, run.id).every((a) => a.resolved?.by === 'pass'));
  } finally { await H.stop(); }
});

test('check gate: the approval waits; Continue stays disabled until the failure is waived with a reason; then the run ends approved', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub();
  try {
    const { run, I, R } = await setup(H, flow('cu-c', ['tests'], SHELL));
    await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    await answer(H, run.id, R, 'review', 'APPROVED', (x) => x.status === 'paused');
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      const gate = page.locator('.gate-checks');
      await gate.waitFor();
      assert.match(await page.locator('.detail-desc').innerText(), /Paused before finish[\s\S]*1 failed check to retry or waive first/);
      assert.match(await gate.innerText(), /would end at finish[\s\S]*1 failed check is unresolved/);
      const cont = gate.getByRole('button', { name: /Continue/ });
      const waive = gate.getByRole('button', { name: 'Waive' });
      assert.ok(await cont.isDisabled()); assert.ok(await waive.isDisabled(), 'no waiver without a reason');
      // still failing: a retry records a new failure and the gate stays
      await gate.getByRole('button', { name: 'Retry' }).click();
      await page.locator('.toast', { hasText: 'failed again' }).waitFor();
      assert.ok(await page.locator('.gate-checks').getByRole('button', { name: /Continue/ }).isDisabled());
      await page.locator('.gate-checks').getByLabel('Reason to waive this failure').fill('timing test is flaky on this machine; passes in CI');
      await page.locator('.gate-checks').getByRole('button', { name: 'Waive' }).click();
      await page.locator('.gate-checks', { hasText: 'Every failed check is resolved' }).waitFor();
      await page.locator('.gate-checks').getByRole('button', { name: /Continue/ }).click();
      await page.locator('.gate-checks').waitFor({ state: 'detached' });
      await page.locator('#runtab-history').click();
      await page.locator('.histlist', { hasText: 'timing test is flaky on this machine' }).waitFor();
    });
    const r = runOf((await H.api('/api/state')).body, run.id);
    assert.equal(r.status, 'done'); assert.equal(r.outcome, 'approved');
    const waived = Object.values(r.checkState.items)[0].closed.at(-1);
    assert.equal(waived.resolution.by, 'waiver'); assert.equal(waived.resolution.reason, 'timing test is flaky on this machine; passes in CI');
  } finally { await H.stop(); }
});

test('a waiver reason belongs to its run: two runs with the same attempt id do not share drafts', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub();
  try {
    const a = await setup(H, flow('cu-d', ['tests'], SHELL));
    await answer(H, a.run.id, a.I, 'implement', 'implemented', checksDone(1));
    await H.api(`/api/runs/${a.run.id}/stop`, {});
    const b = await setup(H, flow('cu-d', ['tests'], SHELL));
    await answer(H, b.run.id, b.I, 'implement', 'implemented', checksDone(1));
    await H.api(`/api/runs/${b.run.id}/stop`, {});
    const st = (await H.api('/api/state')).body;
    assert.equal(openOf(runOf(st, a.run.id))[0].attempt, openOf(runOf(st, b.run.id))[0].attempt, 'the same attempt id in both runs');
    await withPage(H.base, `#/runs/${a.run.id}`, async (page) => {
      await page.locator('#runtab-checks').click();
      const reason = () => page.locator('.run-checks').getByLabel('Reason to waive this failure');
      await reason().fill('only for run A');
      await page.goto(`${H.base}/#/runs/${b.run.id}`);
      await page.locator('.detail-head .mono', { hasText: b.run.id }).waitFor();
      await page.locator('#runtab-checks').click();
      assert.equal(await reason().inputValue(), '', 'run B starts without run A\'s reason');
      assert.ok(await page.locator('.run-checks').getByRole('button', { name: 'Waive' }).isDisabled());
      await page.goto(`${H.base}/#/runs/${a.run.id}`);
      await page.locator('.detail-head .mono', { hasText: a.run.id }).waitFor();
      await page.locator('#runtab-checks').click();
      assert.equal(await reason().inputValue(), 'only for run A', 'run A keeps its draft');
    });
  } finally { await H.stop(); }
});

test('a passed message check in the history offers no re-run; a stale API retry of that older message changes nothing, and the newer failure stays', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub();
  try {
    const { run, I, R } = await setup(H, flow('cu-e', ['ok'], { ok: { type: 'regex', label: 'Says OK', pattern: 'OK' } }));
    await answer(H, run.id, I, 'implement', 'OK implemented', checksDone(1));
    await answer(H, run.id, R, 'review', 'CHANGES REQUESTED', (x) => x.step === 'fix');
    await answer(H, run.id, I, 'fix', 'not good', checksDone(2));
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      await page.locator('#runtab-checks').click();
      const impl = page.locator('.checkround', { hasText: 'implement' });
      await impl.locator('.checkround-btn').click();
      await impl.locator('.cres-pass .cres-btn').click();
      assert.match(await impl.locator('.cres-ctx').innerText(), /Judged the recorded turn/);
      assert.equal(await impl.getByRole('button', { name: /Retry|Run again/ }).count(), 0, 'a passed message check cannot be re-run from the history');
      const r = await H.api(`/api/runs/${run.id}/retry-checks`, { step: 'implement' });
      assert.deepEqual(r.body.effects.map((e) => e.effect), ['stale'], 'older evidence changes nothing');
      assert.equal(r.body.checks[0].verifies, 'message');
      await page.locator('.checkround', { hasText: 're-validated the recorded turn' }).waitFor();
      assert.match(await page.locator('.run-alerts').innerText(), /Says OK[\s\S]*failed on fix[\s\S]*unresolved/);
    });
  } finally { await H.stop(); }
});

test('Checks tab: passed rounds are compact history without Retry; Run again on current code records a new attempt and leaves the finished run\'s outcome alone', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub();
  try {
    const repo = makeRepo(path.join(H.tmp, 'repo'));
    fs.writeFileSync(path.join(repo, 'pass.flag'), '');
    const defs = { tests: { type: 'shell', label: 'Tests pass', command: 'test -f pass.flag', cwd: repo } };
    const { run, I, R } = await setup(H, flow('cu-f', ['tests'], defs));
    await answer(H, run.id, I, 'implement', 'implemented', checksDone(1));
    const done = await answer(H, run.id, R, 'review', 'APPROVED', (x) => x.status === 'done');
    assert.equal(done.outcome, 'approved');
    const before = { history: done.history.length, endedAt: done.endedAt };
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      await page.locator('#runtab-checks').click();
      const checks = page.locator('.run-checks');
      await checks.waitFor();
      assert.match(await checks.locator('.chk-now').innerText(), /No failed check is unresolved/);
      assert.match(await checks.locator('.chk-note').innerText(), /read-only[\s\S]*never changes the run's outcome/);
      assert.equal(await checks.getByRole('button', { name: /^Retry$|Run again/ }).count(), 0, 'no re-run action while the history is collapsed');
      const round = checks.locator('.checkround');
      assert.equal(await round.count(), 1);
      assert.match(await round.innerText(), /implement[\s\S]*1 passed/);
      await round.locator('.checkround-btn').click();
      await round.locator('.cres-pass .cres-btn').click();
      await round.locator('.cres-ctx').waitFor();
      assert.match(await round.locator('.cres-ctx').innerText(), /^Ran in the working tree in repo( · .+)?$/);
      fs.rmSync(path.join(repo, 'pass.flag'));
      await round.getByRole('button', { name: 'Run again on current code' }).click();
      await page.locator('.toast', { hasText: /Ran again on the current code/ }).waitFor();
      await page.locator('.checkround', { hasText: 'ran again on current code' }).waitFor();
      assert.equal(await page.locator('.checkround').count(), 2);
      // The new attempt failed on today's tree: it is unresolved now; the earlier pass stays a pass.
      await page.locator('.chk-now .chkopen', { hasText: 'Tests pass' }).waitFor();
      assert.match(await page.locator('.checkround').last().innerText(), /implement[\s\S]*1 passed/);
    });
    const r = runOf((await H.api('/api/state')).body, run.id);
    assert.equal(r.status, 'done'); assert.equal(r.outcome, 'approved'); assert.equal(r.endedAt, before.endedAt);
    assert.equal(r.history.length, before.history + 1, 'one new attempt, nothing else');
    const last = r.history.at(-1);
    assert.equal(last.event, 'checks'); assert.equal(last.retry, true);
    assert.equal(last.checks[0].verifies, 'workspace'); assert.equal(last.checks[0].pass, false);
    assert.equal(last.checks[0].provenance, undefined);
    assert.equal(r.history.find((h) => h.event === 'checks').checks[0].pass, true, 'the earlier pass is untouched');
    assert.equal(openOf(r).length, 1);
  } finally { await H.stop(); }
});

test('Checks tab: a step with checks that was never visited is hidden until asked; a format failure shows its errors and offers no Retry', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub();
  try {
    fs.writeFileSync(path.join(H.tmp, 'pass.flag'), '');
    const a = await setup(H, flow('cu-h', ['tests'], SHELL));
    await answer(H, a.run.id, a.I, 'implement', 'implemented', checksDone(1));
    await withPage(H.base, `#/runs/${a.run.id}`, async (page) => {
      await page.locator('#runtab-checks').click();
      const unvisited = page.locator('.chk-unvisited');
      await unvisited.waitFor();
      assert.match(await unvisited.innerText(), /Show 1 unvisited step with checks/);
      assert.equal(await page.locator('.chk-unvisited-list').count(), 0, 'hidden by default');
      assert.equal(await page.locator('.checkround', { hasText: 'fix' }).count(), 0);
      await unvisited.getByRole('checkbox').check();
      await page.locator('.chk-unvisited-list li[data-key="fix"]', { hasText: /fix[\s\S]*not visited · Tests pass/ }).waitFor();
    });
    const b = await setup(H, flow('cu-i', ['fmt'], { fmt: { type: 'schema', label: 'Review block', schema: 'review.v1' } }));
    const r = await answer(H, b.run.id, b.I, 'implement', 'no json block here', checksDone(1));
    assert.equal(openOf(r).length, 1); assert.equal(openOf(r)[0].type, 'schema');
    await withPage(H.base, `#/runs/${b.run.id}`, async (page) => {
      const alert = page.locator('.run-alerts .ralert', { hasText: 'Review block' });
      await alert.waitFor();
      assert.equal(await alert.getByRole('button', { name: 'Retry' }).count(), 0, 'no Retry on the alert');
      await page.locator('#runtab-checks').click();
      const card = page.locator('.chk-now .chkopen', { hasText: 'Review block' });
      await card.waitFor();
      assert.equal(await card.getByRole('button', { name: 'Retry' }).count(), 0, 'no Retry on the failure');
      assert.match(await card.innerText(), /corrected block from the implementer[\s\S]*validating the same message again cannot change them/);
      await card.locator('.cres-btn').click();
      assert.match(await card.locator('.cres-detail').innerText(), /no ```json block found/);
      assert.ok(await card.getByRole('button', { name: 'Waive' }).isDisabled(), 'a waiver still needs a reason');
    });
  } finally { await H.stop(); }
});
