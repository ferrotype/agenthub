// The desktop workspace gate through a real disposable hub (the review workspace itself is in test/review-ui.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startHub, makeRepo } from '../helpers.mjs';

test('desktop workspace gate is visible and resumes through its button after a canonical folder correction', async () => {
  const H = await startHub(); let browser;
  try {
    const repo = makeRepo(path.join(H.tmp, 'requested-tree'));
    const flow = { id: 'workspace-ui', name: 'Workspace gate', roles: { implementer: {} }, params: {}, checks: {}, steps: [
      { id: 'work', role: 'implementer', prompt: 'Implement here', next: 'done' },
      { id: 'done', role: 'implementer', terminal: true },
    ] };
    await H.api(`/api/flows/${flow.id}`, flow, 'PUT');
    const run = (await H.api('/api/runs', { flowId: flow.id, launch: { implementer: { provider: 'codex-app', cwd: repo } } })).body;
    await H.hook('codex', 'gate-ui', 'UserPromptSubmit', { prompt: new URL(run.launch.implementer.url).searchParams.get('prompt') });
    await H.hook('codex', 'gate-ui', 'Stop', { last_assistant_message: 'READY', turn_id: 'ready' });
    browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${H.base}/#/runs/${run.id}`);
    await page.getByRole('heading', { name: 'Check desktop folders', exact: true }).waitFor();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `workspace gate fits ${width}px`);
      if (process.env.AGENTHUB_REVIEW_EVIDENCE) await page.screenshot({ path: path.join(process.env.AGENTHUB_REVIEW_EVIDENCE, `workspace-gate-${width}.png`), fullPage: true });
    }
    const retry = page.getByRole('button', { name: 'Retry workspace check', exact: true });
    await retry.click();
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.status, 'paused');
    const alias = path.join(H.tmp, 'alias'); fs.symlinkSync(repo, alias);
    await H.hook('codex', 'gate-ui', 'UserPromptSubmit', { prompt: 'Correct workspace', cwd: alias });
    await page.getByText('Folder differs', { exact: true }).waitFor({ state: 'hidden' });
    await retry.click();
    await retry.waitFor({ state: 'hidden' });
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.status, 'running');
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); }
});
