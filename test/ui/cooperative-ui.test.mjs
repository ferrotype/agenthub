import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { cooperativeFixture, plan } from '../flows/cooperative-helpers.mjs';

const available = fs.existsSync(chromium.executablePath());
test('browser: leaving either cooperative flow restores ordinary defaults without an MCP installation', { skip: !available }, async t => {
  const f = await cooperativeFixture(t, { mcp: false });
  execFileSync('git', ['switch','-c','feature/review'], { cwd: f.repo, stdio: 'pipe' });
  await f.h.hook('claude', 'reviewer', 'SessionStart', { cwd: f.repo });
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  await page.goto(f.h.base + '/#/runs');
  for (const mode of ['cooperative-board', 'cooperative-coordinator']) {
    await page.getByRole('button', { name: 'Start a run', exact: true }).click();
    const dialog = page.getByRole('dialog');
    // Once a flow is picked its card stands alone: "Choose another flow" lists them again.
    const choose = async id => { const other = dialog.getByRole('button', { name: 'Choose another flow' }); if (await other.count()) await other.click(); await dialog.locator(`.flowpick[data-id="${id}"]`).click(); };
    await choose(mode);
    await page.waitForFunction(() => document.querySelector('#ws-shared-worktree')?.checked);
    await choose('parallel-implementation');
    await page.waitForFunction(() => document.querySelector('#ws-role-worktrees')?.checked);
    assert.equal(await dialog.locator('#run-artifacts').inputValue(), 'message');
    await choose(mode);
    await page.waitForFunction(() => document.querySelector('#ws-shared-worktree')?.checked);
    await choose('review-only');
    await page.waitForFunction(() => document.querySelector('#ws-folder')?.checked);
    assert.equal(await dialog.locator('#run-artifacts').inputValue(), 'message');
    assert.equal(await dialog.locator('#run-artifacts option[value=mcp]').isDisabled(), true);
    await dialog.locator('#rm-reviewer-existing').check({ force: true });
    await dialog.locator('#rb-reviewer').selectOption('claude:reviewer');
    await page.waitForFunction(() => !document.querySelector('[role=dialog] button[type=submit]')?.disabled);
    await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
    await page.waitForURL(/#\/runs\/[a-f0-9]+$/);
    const id = page.url().split('/').at(-1), run = await f.read(id);
    assert.equal(run.flowId, 'review-only'); assert.equal(run.transport, 'message');
    assert.equal(run.workspace?.mode || 'folder', 'folder');
    await f.h.api(`/api/runs/${id}/stop`, {});
  }
});

test('browser: select both cooperative modes, configure a shared pool, and inspect task ownership', { skip: !available }, async t => {
  const f = await cooperativeFixture(t);
  for (const sid of ['p','c','a','b']) await f.h.hook('claude', sid, 'SessionStart', { cwd: f.repo });
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(f.h.base + '/#/runs'); await page.getByRole('button', { name: 'Start a run', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('.flowpick[data-id="cooperative-coordinator"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.role-setup').length === 4);
  assert.equal(await dialog.locator('#ws-role-worktrees').count(), 0);
  assert.equal(await dialog.locator('#ws-shared-worktree').isChecked(), true);
  assert.match(await dialog.innerText(), /MCP required/);
  await dialog.locator('#worker-count').fill('3'); await page.waitForFunction(() => document.querySelectorAll('.role-setup').length === 5);
  await dialog.getByRole('button', { name: 'Choose another flow' }).click(); await dialog.locator('.flowpick[data-id="cooperative-board"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.role-setup').length === 4);
  await dialog.locator('#worker-count').fill('2'); await page.waitForFunction(() => document.querySelectorAll('.role-setup').length === 3);
  await dialog.locator('.ws-mode').filter({ has: page.locator('#ws-folder') }).click();
  await page.waitForFunction(() => document.querySelector('#ws-folder')?.checked);
  for (const [role, sid] of [['planner','p'],['worker1','a'],['worker2','b']]) {
    await dialog.locator(`#rm-${role}-existing`).check({ force: true });
    await dialog.locator(`#rb-${role}`).selectOption(`claude:${sid}`);
  }
  await dialog.locator('#instructions-worker1').fill('Focus on implementation');
  await dialog.locator('#rp-task').fill('Cooperative UI fixture'); await dialog.locator('#rp-testCommand').fill('true');
  await page.waitForFunction(() => !document.querySelector('[role=dialog] button[type=submit]')?.disabled);
  const evidence = process.env.AGENTHUB_COOPERATIVE_EVIDENCE;
  if (evidence) { fs.mkdirSync(evidence, { recursive: true }); await page.screenshot({ path: path.join(evidence, 'setup.png'), fullPage: true }); }
  await dialog.getByRole('button', { name: 'Start run', exact: true }).click(); await page.waitForURL(/#\/runs\/[a-f0-9]+$/);
  const id = page.url().split('/').at(-1), run = await f.read(id); assert.equal(run.transport, 'mcp'); assert.equal(run.flow.collaboration.workers[0].instructions, 'Focus on implementation');
  const planner = await f.connect(run, 'planner'); await f.complete(run, planner, plan());
  const ws = await f.workers(id); const task = (await f.read(id)).collaboration.tasks[0];
  assert.equal((await f.claim(ws[0].handle, task.postId)).status, 200);
  await page.reload(); await page.locator('.cooperative-tasks').waitFor();
  assert.match(await page.locator('.cooperative-tasks').innerText(), /claimed/);
  assert.equal(await page.getByRole('button', { name: 'Swap', exact: true }).count(), 0);
  if (evidence) await page.screenshot({ path: path.join(evidence, 'tasks.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 900 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  assert.deepEqual(errors, []);
  await f.h.api(`/api/runs/${id}/stop`, {});
});
