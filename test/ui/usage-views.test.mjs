// Token usage outside the conversation, on the mock: the Sessions list's cost column (and its
// fallback under the model on narrower windows) and a run's Usage tab (run total, roles, hub).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort, sleep } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { chromium = null; }
const available = !!(chromium && fs.existsSync(chromium.executablePath()));
const skip = available ? false : 'playwright-core or its Chromium build is not available';

let mock, base, browser;
before(async () => {
  if (!available) return;
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(ROOT, 'ui', 'mock', 'server.mjs'), '--port', String(port), '--still'], { stdio: 'ignore' });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* not yet */ } await sleep(100); }
  browser = await chromium.launch({ headless: true });
});
after(async () => { await Promise.race([browser?.close(), sleep(5000)]).catch(() => {}); mock?.kill('SIGKILL'); });

async function open(route, { width = 1440, height = 900, colorScheme = 'dark' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${base}/${route}`);
  await page.waitForSelector('main#view');
  return { page, errors, close: () => ctx.close() };
}
const overflows = (page) => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);

test('Sessions list: an Est. cost column at a glance, the same figures under the model on narrower windows', { skip }, async () => {
  const { page, errors, close } = await open('#/sessions');
  try {
    const row = (name) => page.locator('.srow', { hasText: name });
    await row('Rate limiter middleware').waitFor();
    assert.match(await page.locator('th.col-usage').innerText(), /Est\. cost/);
    assert.deepEqual(await row('Rate limiter middleware').locator('td.col-usage .usage-fig > span').allInnerTexts(), ['$12.47', '7.3M tokens']);
    assert.match(await row('Rate limiter review').locator('td.col-usage').innerText(), /\$4\.81\s+3\.6M tokens\s+partial/);
    const unpriced = row('Checkout v2 address form').locator('td.col-usage .usage-fig');
    assert.match(await unpriced.innerText(), /\$2\.31\+\s+3\.6M tokens\s+cost incomplete/);
    assert.match(await unpriced.getAttribute('title'), /4 usage records without a catalog price are not included/);
    assert.equal(await row('Rate limiter middleware').locator('.srow-usage').isVisible(), false, 'shown once on a wide window');
    await page.setViewportSize({ width: 1100, height: 900 });
    assert.equal(await page.locator('th.col-usage').isVisible(), false);
    assert.match(await row('Rate limiter middleware').locator('.srow-usage').innerText(), /\$12\.47\s+7\.3M tokens/);
    assert.equal(await overflows(page), false);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('run Usage tab: the run total, each role with its own split, the hub overhead, and missing usage said plainly', { skip }, async () => {
  const { page, errors, close } = await open('#/runs/r2', { colorScheme: 'light' });
  try {
    await page.locator('#runtab-usage').click();
    const runPanel = page.getByRole('region', { name: 'Run token usage' });
    await runPanel.waitFor();
    assert.equal(await runPanel.locator('.usage-tile-cost .usage-v').innerText(), '$2.27+');
    assert.match(await runPanel.locator('.chip', { hasText: 'time-window estimate' }).getAttribute('title'), /Time-window estimate; requests crossing run boundaries may be partial/);
    assert.equal(await runPanel.locator('.usage-bar').count(), 0, 'Claude and Codex output together: no single-colour split for the total');
    // Details open per kind: the run's table, not the hub's.
    await runPanel.getByRole('button', { name: 'Details' }).click();
    assert.match(await runPanel.locator('tr', { hasText: 'gpt-6-astra-preview' }).innerText(), /no price/);
    const hub = page.getByRole('region', { name: 'Hub token usage' });
    assert.equal(await hub.getByRole('button', { name: 'Details' }).getAttribute('aria-expanded'), 'false');
    assert.deepEqual(await hub.locator('.usage-tile .usage-v').allInnerTexts(), ['$0.15', '464K', '413K', '0', '0', '51.4K']);

    const roles = page.locator('table.usage-roles tbody tr');
    assert.equal(await roles.count(), 2);
    const cells = async (i) => (await roles.nth(i).locator('th, td').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
    assert.deepEqual(await cells(0), ['Implementer', 'Checkout v2 address form', '$1.66+ 2.6M tokens cost incomplete', '', '$2.31+ 3.6M tokens cost incomplete']);
    assert.deepEqual(await cells(1), ['Reviewer', 'Storefront copy pass', '$0.61 569K tokens', '', '$1.05 982K tokens']);
    assert.equal(await page.locator('table.usage-roles .usage-bar-thin').count(), 2);
    assert.equal(await roles.nth(0).locator('.usage-seg.usage-part-output').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(16, 163, 127)', 'a Codex role’s output in the Codex colour');
    assert.equal(await roles.nth(1).locator('.usage-seg.usage-part-output').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(217, 119, 87)', 'a Claude role’s output in the Claude colour');
    assert.match(await page.locator('.usage-legend').innerText(), /Input\s+Cache write\s+Cache read\s+Output/);
    assert.match(await page.locator('.run-usage').innerText(), /Session lifetime counts everything the session did[\s\S]*Both exclude subagents\./);
    assert.equal(await overflows(page), false);
    await page.setViewportSize({ width: 390, height: 900 });
    assert.equal(await overflows(page), false, 'the role table scrolls inside its own box');

    await page.goto(`${base}/#/runs/r3`);
    await page.locator('#runtab-usage').click();
    const none = page.getByRole('region', { name: 'Run token usage' }).filter({ hasText: 'Not available' });
    await none.waitFor(); // the hash route renders r3 after the click
    assert.match(await none.innerText(), /Not available\s*No usage recorded for its sessions yet\./);
    assert.deepEqual((await page.locator('table.usage-roles tbody tr').first().locator('td').allInnerTexts()).map((t) => t.trim()).slice(1), ['—', '', '—'], 'no zeros, no empty bar');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});
