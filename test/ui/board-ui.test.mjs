// Browser acceptance for pull-only board browsing, contextual status, owner actions and stored history.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort, sleep, startHub, makeRepo } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let chromium;
try { ({ chromium } = await import('playwright-core')); } catch { /* optional browser tooling */ }
const available = chromium && fs.existsSync(chromium.executablePath());
const options = { skip: available ? false : 'playwright-core or cached Chromium unavailable', timeout: 60000 };
let browser;
before(async () => { if (available) browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); });

async function mockFixture(fn) {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'ui/mock/server.mjs'), '--port', String(port), '--still'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stderr.on('data', (c) => { log += c; });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) { try { ready = (await fetch(`${base}/healthz`)).ok; } catch { /* starting */ } if (ready) break; await sleep(50); }
    assert.ok(ready, log);
    await withPage(base, fn);
    assert.equal(log, '', 'no mock errors');
  } finally { await new Promise((resolve) => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); child.kill('SIGTERM'); }); }
}
async function withPage(base, fn) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  try { await page.goto(`${base}/#/board`); await page.getByRole('button', { name: 'Apply filters' }).waitFor(); await page.waitForFunction(() => Number(document.querySelector('.board-list')?.dataset.revision) > 0); await fn(page, base); assert.deepEqual(errors, [], 'no page or console errors'); }
  catch (err) { err.message += `\nBrowser errors: ${errors.join('; ')}`; throw err; }
  finally { await ctx.close(); }
}
const cards = (page) => page.locator('.board-card');
const titles = async (page) => cards(page).locator('h3').allTextContents();
async function apply(page) {
  const previous = await page.locator('.board-list').getAttribute('data-revision');
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/board' && r.request().method() === 'GET');
  await page.getByRole('button', { name: 'Apply filters' }).click(); await response;
  await page.waitForFunction((previous) => document.querySelector('.board-list')?.dataset.revision !== previous, previous);
}
async function openPost(page, title) { await cards(page).getByRole('link', { name: title, exact: true }).click(); await page.getByRole('complementary', { name: 'Board post' }).getByRole('heading', { name: title, exact: true }).waitFor(); }

test('board filters preserve contextual statuses, replacement history and private scopes; reads stay pull-only', options, async () => mockFixture(async (page, base) => {
  assert.ok((await titles(page)).includes('Path changed on main, feature still matches'));
  assert.ok(!(await titles(page)).includes('Old retry rounding rule'));
  assert.ok(!(await titles(page)).includes('Unused advice expires'));
  assert.match(await cards(page).first().innerText(), /Unknown/);
  const checkout = page.getByLabel('Checkout', { exact: true });
  const main = await checkout.locator('option').evaluateAll((opts) => opts.find((o) => o.textContent.endsWith('(main)'))?.value);
  await checkout.selectOption(main); await apply(page);
  assert.ok(!(await titles(page)).includes('Path changed on main, feature still matches'), 'contextual drift hides only in main');
  await page.getByLabel('Freshness', { exact: true }).selectOption('drifted'); await apply(page);
  assert.deepEqual(await titles(page), ['Path changed on main, feature still matches']);
  await openPost(page, 'Path changed on main, feature still matches');
  const detail = page.getByRole('complementary', { name: 'Board post' });
  assert.match(await detail.innerText(), /Git context[\s\S]*Changed in this checkout[\s\S]*src\/limiter\/bucket.ts/);
  const feature = await checkout.locator('option').evaluateAll((opts) => opts.find((o) => o.textContent.includes('(feat/rate-limit)'))?.value);
  await checkout.selectOption(feature); await page.getByLabel('Freshness', { exact: true }).selectOption(''); await apply(page);
  assert.ok((await titles(page)).includes('Path changed on main, feature still matches'));
  await page.getByLabel('Include superseded').check(); await apply(page);
  await openPost(page, 'Old retry rounding rule');
  assert.match(await detail.locator('.board-history').innerText(), /Replaced by/);
  assert.ok(await detail.getByRole('button', { name: 'Delete post', exact: true }).isDisabled(), 'history cannot be deleted');
  await detail.locator('.board-history a').click();
  await detail.getByRole('heading', { name: 'Round Retry-After up to whole seconds', exact: true }).waitFor();
  assert.match(await detail.locator('.board-body').innerText(), /<script>/);
  assert.equal(await page.evaluate(() => window.boardInjected), undefined, 'board content renders as escaped data');
  assert.match(await detail.locator('.board-notice').innerText(), /carry no user authority/);
  await page.getByLabel('Post kind').selectOption('gotcha'); await apply(page);
  assert.deepEqual(await titles(page), ['Old retry rounding rule']);
  await page.getByLabel('Include faded and retracted').check(); await apply(page);
  assert.ok((await titles(page)).includes('Unused advice expires'));
  await page.getByLabel('Post kind').selectOption(''); await page.getByLabel('Board scope').selectOption('run:r1'); await apply(page);
  assert.deepEqual(await titles(page), ['Test the burst boundary']);
  await page.getByLabel('Board scope').selectOption('tree:ag-board-demo'); await apply(page);
  assert.deepEqual(await titles(page), ['Document the interface']);
  await openPost(page, 'Document the interface');
  assert.match(await detail.innerText(), /Claimed by[\s\S]*ag-worker-demo/);
  await detail.getByRole('button', { name: 'Release claim' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Release claim', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
  assert.match(await detail.innerText(), /Task state[\s\S]*open/);
  await page.getByLabel('Board scope').selectOption('shared'); await apply(page);
  await page.getByRole('link', { name: 'Close post' }).click();
  // A server-side write does not update this board through SSE or the generic render timer.
  await fetch(`${base}/api/board`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'pull-only', kind: 'learning', title: 'Appears only after refresh', body: 'No push notification.' }) });
  await sleep(600);
  assert.ok(!(await titles(page)).includes('Appears only after refresh'));
  await page.getByRole('button', { name: 'Refresh board' }).click();
  await cards(page).getByRole('link', { name: 'Appears only after refresh', exact: true }).waitFor();
  for (const width of [390, 860, 1400]) { await page.setViewportSize({ width, height: 900 }); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1), false, `no overflow at ${width}`); }
}));

test('owner rating, retraction and deletion dialogs show exact stored effects without deleting referenced content', options, async () => mockFixture(async (page, base) => {
  await openPost(page, 'Keep one clock read per bucket update');
  const detail = page.getByRole('complementary', { name: 'Board post' });
  await detail.getByRole('button', { name: 'Helpful', exact: true }).click();
  await detail.getByText('1 helpful · 0 inaccurate', { exact: true }).waitFor();
  await detail.getByRole('button', { name: 'Inaccurate', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Submit rating' }).click();
  await page.getByRole('dialog').getByText('Enter a reason of 1–300 characters.', { exact: true }).waitFor();
  await page.getByRole('dialog').getByLabel('Reason', { exact: true }).fill('The implementation uses a monotonic clock.');
  await page.getByRole('dialog').getByRole('button', { name: 'Submit rating' }).click();
  await detail.getByText('0 helpful · 1 inaccurate', { exact: true }).waitFor();
  assert.match(await detail.locator('.board-votes').innerText(), /monotonic clock/);
  await detail.getByRole('button', { name: 'Retract', exact: true }).click();
  await page.getByRole('dialog').getByLabel('Reason', { exact: true }).fill('Replaced by current implementation notes.');
  await page.getByRole('dialog').getByRole('button', { name: 'Retract post', exact: true }).click();
  await detail.locator('.board-history').getByText(/Retracted:/).waitFor();
  assert.ok(!(await titles(page)).includes('Keep one clock read per bucket update'));
  const stored = await (await fetch(`${base}/api/board/bp-demo-1`)).json();
  assert.ok(stored.retractedAt, 'retraction retains data');
  assert.equal(stored.votes.length, 1);
  await detail.getByRole('button', { name: 'Delete post', exact: true }).click();
  const dlg = page.getByRole('dialog');
  assert.match(await dlg.innerText(), /repository links, votes, confirmation history and cached Git checks/);
  assert.match(await dlg.innerText(), /post: 1[\s\S]*repos: 1[\s\S]*votes: 1/);
  assert.match(await dlg.innerText(), /Referenced artifacts and messages stay stored/);
  await dlg.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await page.getByText(/Deleted 1 post, 1 repos, 1 votes/).waitFor();
  assert.equal((await fetch(`${base}/api/board/bp-demo-1`)).status, 404);
}));

test('real hub board API supports owner browser actions and permanent deletion with disposable state', options, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-board-ui-'));
  const H = await startHub({ home });
  try {
    const repo = makeRepo(path.join(home, 'repository'));
    await H.hook('claude', 'board-ui-reader', 'SessionStart', { cwd: repo });
    const created = await H.api('/api/board', { requestId: 'real-browser-post', scope: 'shared', kind: 'learning', title: 'Browser-owned test note', body: 'Read-only knowledge. <img src=x onerror=alert(1)>', paths: ['README.md'], repos: [repo] });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.post.id;
    await withPage(H.base, async (page) => {
      // A draft control value must not change the context displayed by get, or used by a vote.
      await page.getByLabel('Checkout', { exact: true }).selectOption(repo);
      const initialGet = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/board/${id}`);
      await openPost(page, 'Browser-owned test note');
      assert.equal(new URL((await initialGet).url()).searchParams.has('checkout'), false);
      const detail = page.getByRole('complementary', { name: 'Board post' });
      assert.match(await detail.locator('.board-git').innerText(), /No matching checkout/);
      assert.match(await detail.innerText(), /No checkout selected: a helpful vote refreshes age without a Git confirmation/);
      await detail.getByRole('button', { name: 'Helpful', exact: true }).click();
      await detail.getByText('1 helpful · 0 inaccurate', { exact: true }).waitFor();
      let p = (await H.api(`/api/board/${id}`)).body;
      assert.equal(p.removalPreview.confirmations, 1, 'an unapplied checkout produces no Git confirmation');
      assert.match(await detail.locator('.board-git').innerText(), /No matching checkout/, 'refresh after voting preserves the applied context');
      const appliedGet = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/board/${id}` && new URL(r.url()).searchParams.get('checkout') === repo);
      await apply(page); await appliedGet;
      await detail.getByText(repo, { exact: true }).first().waitFor();
      const confirmedGet = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/board/${id}`);
      await detail.getByRole('button', { name: 'Helpful', exact: true }).click();
      await confirmedGet;
      p = (await H.api(`/api/board/${id}`)).body;
      assert.equal(p.helpful, 1);
      assert.equal(p.removalPreview.confirmations, 2, 'Apply selects the checkout for the next helpful confirmation');
      assert.ok(p.votes.some((v) => v.verdict === 'helpful'));
      await detail.getByRole('button', { name: 'Delete post', exact: true }).click();
      assert.match(await page.getByRole('dialog').innerText(), /confirmations: 2/);
      await page.getByRole('dialog').getByRole('button', { name: 'Delete permanently', exact: true }).click();
      await page.getByText(/Deleted 1 post/).waitFor();
      assert.equal((await H.api(`/api/board/${id}`)).status, 404);
    });
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});
