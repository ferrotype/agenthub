// Browser tests for check status on a real (isolated) hub: resolved failures read as history, unresolved ones can be
// retried on a finished run, and the check gate before a successful end needs an audited waiver or a pass.
// Skipped (not failed) when playwright-core or its cached Chromium is unavailable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sleep, startHub } from './helpers.mjs';
import { runOf, openOf, checkAlerts, flow, SHELL, setup, answer, checksDone } from './check-helpers.mjs';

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
      assert.equal(await page.locator('#runtab-flow .count-hot').count(), 0, 'no failed-check badge');
      await page.locator('#runtab-flow').click();
      const impl = page.locator('.checkstep', { hasText: 'implement' });
      assert.match(await impl.locator('.cres-resolved').innerText(), /failed earlier[\s\S]*resolved: passed again on fix/);
      assert.match(await page.locator('.checkstep', { hasText: 'fix' }).locator('.cres-pass').innerText(), /passed/);
      await page.goto(`${H.base}/#/overview`);
      await page.locator('.attn').waitFor();
      assert.equal(await page.locator('.attn-list:not(.attn-acked) .attn-item', { hasText: `Check "Tests pass" failed in run ${run.id}` }).count(), 0, 'not in Needs you');
      await page.getByRole('button', { name: /Show acknowledged and resolved/ }).click();
      assert.match(await page.locator('.attn-acked .attn-item', { hasText: `run ${run.id}` }).first().innerText(), /Resolved: the check passed again on fix/);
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
      assert.match(await page.locator('#runtab-flow .count-hot').innerText(), /1/);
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
      await page.locator('#runtab-flow').click();
      const reason = () => page.locator('.run-checks').getByLabel('Reason to waive this failure');
      await reason().fill('only for run A');
      await page.goto(`${H.base}/#/runs/${b.run.id}`);
      await page.locator('.detail-head .mono', { hasText: b.run.id }).waitFor();
      await page.locator('#runtab-flow').click();
      assert.equal(await reason().inputValue(), '', 'run B starts without run A\'s reason');
      assert.ok(await page.locator('.run-checks').getByRole('button', { name: 'Waive' }).isDisabled());
      await page.goto(`${H.base}/#/runs/${a.run.id}`);
      await page.locator('.detail-head .mono', { hasText: a.run.id }).waitFor();
      await page.locator('#runtab-flow').click();
      assert.equal(await reason().inputValue(), 'only for run A', 'run A keeps its draft');
    });
  } finally { await H.stop(); }
});

test('a retry of an older message than the failing one says it changed nothing (stale), and the failure stays', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub();
  try {
    const { run, I, R } = await setup(H, flow('cu-e', ['ok'], { ok: { type: 'regex', label: 'Says OK', pattern: 'OK' } }));
    await answer(H, run.id, I, 'implement', 'OK implemented', checksDone(1));
    await answer(H, run.id, R, 'review', 'CHANGES REQUESTED', (x) => x.step === 'fix');
    await answer(H, run.id, I, 'fix', 'not good', checksDone(2));
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      await page.locator('#runtab-flow').click();
      await page.locator('.checkstep', { hasText: 'implement' }).getByRole('button', { name: 'Retry' }).click();
      await page.locator('.toast', { hasText: 'older evidence changes nothing' }).waitFor();
      assert.match(await page.locator('.run-alerts').innerText(), /Says OK[\s\S]*failed on fix[\s\S]*unresolved/);
    });
  } finally { await H.stop(); }
});
