// The Workers tree under a session's usage panel, on the mock (ui/mock/worker-tree.mjs): loaded when
// opened, nested by evidence, gaps flagged, and the same totals however it is expanded.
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
const S3 = 'claude:b3d0c7e1-2a4f-4e6b-8c9d-0e1f2a3b4c5d'; // "Flaky settlement test" in the mock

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

test('Workers: opened on request, nested by evidence, gaps flagged, totals unchanged by expanding', { skip }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' });
  const page = await ctx.newPage();
  const errors = []; const requests = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', (r) => { if (r.url().includes('/usage/workers')) requests.push(r.url()); });
  try {
    await page.goto(`${base}/#/conversations/${encodeURIComponent(S3)}`);
    const panel = page.getByRole('region', { name: 'Token usage' });
    await panel.waitFor();
    const toggle = panel.getByRole('button', { name: 'Workers (6)' });
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(requests.length, 0, 'nothing is fetched until the tree is opened');
    const withSubagents = (await panel.locator('.usage-tree-row .usage-tree').last().locator('.usage-fig-cost').last().innerText()).trim();

    await toggle.click();
    const table = panel.getByRole('table', { name: 'Workers of this session' });
    await table.waitFor();
    const names = async () => (await table.locator('tbody th.wtree-name .wtree-label').allInnerTexts()).map((t) => t.trim());
    assert.deepEqual(await names(), ['This session', 'Trace DB setup', 'Settlement repro (3 of 3)', 'Parent unknown', 'Plan']);
    const rootRow = table.locator('tr.wtree-session');
    const combined = async () => (await rootRow.locator('td.num').last().locator('.usage-fig-cost').innerText()).trim();
    const before = await combined();
    assert.equal(before, withSubagents, 'the tree\'s total is the panel\'s “with subagents” figure');
    assert.match(await table.locator('tr', { hasText: 'Plan' }).innerText(), /no transcript/);
    assert.match(await table.locator('tr', { hasText: 'Plan' }).locator('.chip', { hasText: 'no transcript' }).getAttribute('title'), /no transcript of its own was found/);
    assert.match(await table.locator('tr', { hasText: 'Settlement repro' }).locator('.usage-fig').last().innerText(), /partial/);

    // Expanding shows the grandchild and the workflow's workers; no figure changes.
    await table.getByRole('button', { name: 'Expand Trace DB setup' }).click();
    await table.getByRole('button', { name: 'Expand Settlement repro' }).click();
    await table.locator('tr', { hasText: 'Check migration order' }).waitFor();
    await table.locator('tr', { hasText: 'workflow-subagent' }).first().waitFor();
    assert.equal((await names()).length, 9);
    assert.equal(await table.locator('tr', { hasText: 'Plan' }).locator('.chip', { hasText: 'parent unknown' }).count(), 0, 'the group already says it');
    assert.equal(await combined(), before);
    assert.match(await table.locator('tr', { hasText: 'Check migration order' }).innerText(), /1 repeated/);
    await table.getByRole('button', { name: 'Collapse Trace DB setup' }).click();
    assert.equal(await combined(), before);
    assert.equal(requests.length, 1, 'expanding rows fetches nothing');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1), false);
    assert.ok(!(await table.innerText()).includes('/'), 'no file paths');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
