// App-wide signals on the mock: the tab's title carries what needs you (also while the tab is
// hidden), desktop notifications are opt-in and only for what is new, a notice leads with where to
// go, actions say that they worked, the Boards page follows the other pages, and the palette finds
// what was typed.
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

async function open(route, { width = 1440, height = 900, init = null, intercept = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, reducedMotion: 'reduce' });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  if (intercept) await intercept(page);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${base}/${route}`);
  await page.waitForSelector('main#view');
  return { page, errors, close: () => ctx.close() };
}
const flat = (t) => t.replace(/\s+/g, ' ').trim();
const post = (p, body = {}) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const titleIs = (page, title) => page.waitForFunction((t) => document.title === t, title);

test('the tab title counts what needs you, in a hidden tab too, and notifications are opt-in and only for what is new', { skip }, async () => {
  const { page, errors, close } = await open('#/overview', { init: () => {
    window.__notes = [];
    class FakeNotification {
      constructor(title, options) { window.__notes.push({ title, ...options }); }
      close() {}
      static permission = 'default';
      static async requestPermission() { FakeNotification.permission = 'granted'; return 'granted'; }
    }
    window.Notification = FakeNotification;
  } });
  try {
    await page.locator('.attn-item').first().waitFor();
    const waiting = await page.locator('.attn-list:not(.attn-acked) .attn-item').count();
    await titleIs(page, `(${waiting}) Overview · agent hub`);
    await page.goto(`${base}/#/runs`);
    await titleIs(page, `(${waiting}) Runs · agent hub`);
    await page.goto(`${base}/#/overview`);

    const notify = page.getByRole('button', { name: 'Notify me' });
    assert.equal(await notify.getAttribute('aria-pressed'), 'false');
    await notify.click();
    await page.getByRole('button', { name: 'Notifications on' }).waitFor();
    await page.locator('.toast', { hasText: 'You get a desktop notification when something needs you and this tab is in the background.' }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('agenthub.notify')), 'true');
    assert.deepEqual(await page.evaluate(() => window.__notes), [], 'nothing for what was already waiting');

    // The tab goes to the background: no frame is drawn there, so the page does not render.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      window.requestAnimationFrame = () => 0;
    });
    assert.equal((await post('/api/runs/r1/advance', { stepId: 'finish' })).status, 200);
    await titleIs(page, `(${waiting + 1}) Overview · agent hub`);
    await page.waitForFunction(() => window.__notes.length === 1);
    const note = (await page.evaluate(() => window.__notes))[0];
    assert.equal(note.title, 'Run r1 finished: approved');
    assert.match(note.body, /ended at "Finish"/);
    assert.match(note.tag, /^agenthub:a\d+$/);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a notice leads with where to go; acknowledging says what it did; an empty list explains the digest', { skip }, async () => {
  const { page, errors, close } = await open('#/overview');
  try {
    const item = page.locator('.attn-list:not(.attn-acked) .attn-item', { hasText: 'Round 1 review: tests failing' });
    await item.waitFor();
    assert.deepEqual((await item.locator('.attn-actions > *').allInnerTexts()).map(flat), ['Open run', 'Ack']);
    assert.equal(await item.getByRole('link', { name: 'Open run' }).getAttribute('href'), '#/runs/r1');
    const session = page.locator('.attn-list:not(.attn-acked) .attn-item', { hasText: 'Flaky settlement test needs your permission' });
    assert.match(await session.getByRole('link', { name: 'Open session' }).getAttribute('href'), /^#\/conversations\/claude/);
    await item.getByRole('button', { name: 'Ack' }).click();
    await page.locator('.toast', { hasText: 'Acknowledged. It stays under “Show acknowledged and resolved”.' }).waitFor();
    await item.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await page.locator('.toast', { hasText: 'Digest refreshed' }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await close(); }

  // Nothing open while the digest (the model's prose) still names something: the panel says how the two differ.
  const calm = await open('#/overview', { intercept: (page) => page.route('**/api/state', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.alerts = [];
    for (const s of body.sessions) s.attention = null;
    await route.fulfill({ response: res, json: body });
  }) });
  try {
    await calm.page.locator('.attn-calm').waitFor();
    assert.match(await calm.page.locator('.digest-body').innerText(), /Needs you:/);
    assert.equal(await calm.page.locator('.attn-note').innerText(), 'The digest’s “Needs you” line is the model’s reading of the session summaries. It is not a notice, and it can name things you have acknowledged here.');
    await titleIs(calm.page, 'Overview · agent hub');
    assert.deepEqual(calm.errors, []);
  } finally { await calm.close(); }
});

test('actions that used to leave no trace say that they worked', { skip }, async () => {
  const { page, errors, close } = await open('#/repos');
  try {
    await page.locator('[data-act=repo-refresh]').first().waitFor();
    await page.locator('[data-act=repo-refresh]').first().click();
    await page.locator('.toast', { hasText: 'refreshed' }).waitFor();
    await page.goto(`${base}/#/activity`);
    await page.locator('[data-act=llm-reload]').click();
    await page.locator('.toast', { hasText: 'LLM status reloaded' }).waitFor();
    // A session the hub does not know: on a narrow window the list of sessions takes its place, on a wide one a link leads out.
    await page.setViewportSize({ width: 600, height: 800 });
    await page.goto(`${base}/#/conversations/claude:not-a-session`);
    await page.locator('.conv-picker .picker-list').first().waitFor();
    assert.equal(await page.getByRole('link', { name: 'Show all sessions' }).isVisible(), false);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('link', { name: 'Show all sessions' }).click();
    await page.waitForURL(/#\/sessions$/);
    // Asking the hub for a session it does not know answers 404, which the browser logs.
    assert.deepEqual(errors.filter((e) => !/status of 404/.test(e)), []);
  } finally { await close(); }
});

test('Boards: one title, posts across the width until one is opened, plain card titles', { skip }, async () => {
  const { page, errors, close } = await open('#/board');
  try {
    const cards = page.locator('.board-card');
    await cards.first().waitFor();
    assert.equal(await page.locator('#view h2').count(), 0, 'the top bar already says Boards');
    assert.equal(await page.locator('.topbar-title').innerText(), 'Boards');
    assert.equal(await page.locator('.board-detail').count(), 0, 'no empty pane');
    const boxes = await cards.evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; }));
    assert.ok(boxes.length >= 2 && boxes[0][1] === boxes[1][1] && boxes[0][0] < boxes[1][0], 'posts sit side by side');
    assert.equal(await cards.first().locator('h3 a').evaluate((el) => getComputedStyle(el).textDecorationLine), 'none');
    assert.ok((await page.locator('.board-filters').boundingBox()).height < 230, 'the filters are one compact panel');
    await cards.first().locator('h3 a').click();
    await page.locator('.board-detail #board-post-title').waitFor();
    const list = await page.locator('.board-list').boundingBox();
    const detail = await page.locator('.board-detail').boundingBox();
    assert.ok(list.x + list.width <= detail.x, 'an open post sits beside the list');
    await page.locator('.board-close').click();
    await page.locator('.board-detail').waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1), false);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('the palette finds what was typed: whole words anywhere, letters in order only in titles and from five letters on', { skip }, async () => {
  const { page, errors, close } = await open('#/overview');
  try {
    const results = async (q) => { await page.locator('.pal-input').fill(q); await sleep(200); return page.locator('.pal-title').allTextContents(); };
    await page.locator('[data-act=open-palette]').click();
    const rate = await results('rate');
    assert.ok(rate.length >= 3 && rate.every((t) => /rate/i.test(t)), rate.join(' | '));
    assert.ok(!rate.includes('Overview') && !rate.includes('Boards') && !rate.includes('Conversations'));
    const words = await results('ledger review');
    assert.ok(words.includes('Rate limiter review'), words.join(' | '));
    assert.deepEqual((await results('imprev')).slice(0, 2).map((t) => /Implement → review/.test(t)), [true, true]);
    assert.equal((await results('runs'))[0], 'Runs');
    assert.deepEqual(await results('zzzz'), []);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});
