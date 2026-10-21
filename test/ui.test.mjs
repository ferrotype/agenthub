// Browser tests for the UI, driven with playwright-core against the mock API and a real empty hub.
// Skipped (not failed) when playwright-core or its cached Chromium is unavailable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort, sleep, startHub } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { chromium = null; }
const available = !!(chromium && fs.existsSync(chromium.executablePath()));
const skipNote = available ? false : 'playwright-core or its Chromium build is not available';

let mock, mockBase, browser;
const errors = [];

async function startMock() {
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(ROOT, 'ui', 'mock', 'server.mjs'), '--port', String(port), '--still'], { stdio: ['ignore', 'pipe', 'pipe'] });
  mockBase = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${mockBase}/healthz`)).ok) return; } catch { /* not yet */ } await sleep(100); }
  throw new Error('mock did not start');
}

async function sessionIdByName(name) {
  const st = await (await fetch(`${mockBase}/api/state`)).json();
  const s = st.sessions.find((x) => x.name === name);
  if (!s) throw new Error(`mock has no session named ${name}`);
  return s.id;
}

async function withPage(base, route, fn) {
  errors.length = 0;
  const page = await newPage(base, route);
  try { await fn(page); } finally { await page.close().catch(() => {}); }
  assert.deepEqual(errors, [], 'no console/page errors');
}

async function newPage(base, route = '#/overview') {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  await page.goto(`${base}/${route}`);
  await page.waitForSelector('main#view');
  return page;
}

before(async () => {
  if (!available) return;
  await startMock();
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await Promise.race([browser?.close(), sleep(5000)]).catch(() => {});
  mock?.kill('SIGKILL');
});

test('every view renders on the mock without console errors', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  const expect = { overview: /Digest|Needs you|Live sessions/, sessions: /All agents|Status/, conversations: /Rate limiter|Send|message/i, flows: /Implement/, runs: /run/i, repos: /worktree|repo/i, activity: /Hub log|Ask the hub/ };
  for (const [route, re] of Object.entries(expect)) {
    await page.goto(`${mockBase}/#/${route}`);
    await page.waitForSelector('main#view');
    await sleep(250);
    const text = await page.locator('main#view').innerText();
    assert.match(text, re, `view ${route}`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    assert.equal(overflow, false, `no horizontal overflow on ${route}`);
  }
}));

test('start-run wizard creates a run and lands on its page', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  const st = await (await fetch(`${mockBase}/api/state`)).json();
  const free = st.sessions.filter((x) => x.status !== 'ended' && !x.run).map((x) => x.id);
  assert.ok(free.length >= 2, 'mock has two unbound live sessions');
  await page.getByRole('button', { name: /Start a run/ }).first().click();
  const dlg = page.locator('[role=dialog]');
  await dlg.waitFor();
  // pick the relay flow when the mock has it, otherwise the first flow card
  const relay = dlg.locator('label:has(input[type=radio][value="relay"])');
  if (await relay.count()) await relay.first().click(); else await dlg.locator('label:has(input[type=radio])').first().click();
  await sleep(300);
  const selects = dlg.getByRole('combobox');
  const n = await selects.count();
  for (let i = 0; i < Math.min(n, 3); i++) await selects.nth(i).selectOption(free[i % free.length]);
  const required = dlg.locator('textarea[required], input[type=text][required]');
  for (let i = 0; i < await required.count(); i++) await required.nth(i).fill('ui test task');
  await dlg.locator('button[type=submit]').click();
  const outcome = await Promise.race([
    page.waitForURL(/#\/runs\/[0-9a-z]+/, { timeout: 10000 }).then(() => 'navigated'),
    page.locator('.toast, [class*=toast]').filter({ hasText: /fail|error|cannot|not /i }).first().innerText({ timeout: 10000 }).then((t) => `error toast: ${t}`).catch(() => null),
  ]);
  assert.equal(outcome, 'navigated', String(outcome));
  await page.getByText(/Run started/).first().waitFor();
}));

test('send-to dialog and the conversation composer deliver messages', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  await page.getByTitle('Send a message to any live session').click();
  const dlg = page.locator('[role=dialog]');
  await dlg.waitFor();
  await dlg.locator('input[type=radio][name=send-target]').first().check({ force: true });
  await dlg.locator('#send-text').fill('hello from the ui test');
  await dlg.locator('#send-text').press('Meta+Enter');
  await page.getByText(/Message sent/).first().waitFor({ timeout: 10000 });
  // composer in a conversation (deep link by id)
  const sid = await sessionIdByName('Rate limiter middleware');
  await page.goto(`${mockBase}/#/conversations/${encodeURIComponent(sid)}`);
  await page.waitForSelector('main#view');
  const box = page.locator('textarea[placeholder^="Tell"]');
  await box.waitFor();
  await box.fill('composer message');
  await box.press('Meta+Enter');
  await page.getByText(/Message sent/).first().waitFor({ timeout: 10000 });
}));

test('mute and unmute a session from its conversation', { skip: skipNote }, async () => {
  const sid = await sessionIdByName('Rate limiter middleware');
  await withPage(mockBase, `#/conversations/${encodeURIComponent(sid)}`, async (page) => {
  await page.getByRole('button', { name: /^Mute$/ }).click();
  await page.getByRole('button', { name: /^Unmute$/ }).waitFor({ timeout: 10000 });
  await page.getByText(/Muted/).first().waitFor();
  await page.getByRole('button', { name: /^Unmute$/ }).click();
  await page.getByRole('button', { name: /^Mute$/ }).waitFor({ timeout: 10000 });
  });
});

test('theme toggle and command palette', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  const before = await page.evaluate(() => document.documentElement.getAttribute('data-theme') || 'system');
  await page.getByRole('button', { name: /Switch to (light|dark) theme/ }).click();
  const after = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  assert.ok(after && after !== before, `theme changed (${before} → ${after})`);
  await page.keyboard.press('Meta+k');
  await page.locator('.pal-item').first().waitFor({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await sleep(200);
  assert.equal(await page.locator('.pal-item').count(), 0);
}));

test('an empty real hub renders its empty states without errors', { skip: skipNote }, async () => {
  const H = await startHub();
  try {
    await withPage(H.base, '#/overview', async (page) => {
      for (const route of ['overview', 'sessions', 'conversations', 'flows', 'repos', 'activity']) {
        await page.goto(`${H.base}/#/${route}`);
        await page.waitForSelector('main#view');
        await sleep(200);
      }
      assert.ok((await page.locator('main#view').innerText()).length > 0);
    });
  } finally { await H.stop(); }
});
