// The run page on the mock: nothing scrolls sideways, the tab bar fits and stays reachable, the list
// shows whole titles and steps aside for a review, the Flow tab draws the flow once and names roles,
// and the Messages tab tells replies and instructions apart.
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
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${base}/${route}`);
  await page.waitForSelector('main#view');
  return { page, errors, close: () => ctx.close() };
}
const flat = (t) => t.replace(/\s+/g, ' ').trim();
const openRun = async (page, id) => { await page.goto(`${base}/#/runs/${id}`); await page.locator('.run-detail .detail-id .mono', { hasText: new RegExp(`^${id}$`) }).waitFor(); };
/** How far the page's own scroller can scroll sideways (0 when everything fits). */
const sideways = (page) => page.evaluate(() => { const v = document.getElementById('view'); return Math.max(v.scrollWidth - v.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth); });
const tabBar = (page) => page.evaluate(() => { const t = document.querySelector('.run-tabs'); const r = t.getBoundingClientRect(); return { scrolls: t.scrollWidth - t.clientWidth, top: Math.round(r.top), icons: [...t.querySelectorAll('.tab > .ic')].filter((i) => getComputedStyle(i).display !== 'none').length }; });

test('a long row of tool names, or a long session name, is cut and never pushes the page sideways', { skip }, async () => {
  const { page, errors, close } = await open('#/runs/r1');
  try {
    await page.locator('#runtab-messages').click();
    const names = page.locator('.run-archive .tgroup-names').first();
    await names.waitFor();
    assert.equal(await sideways(page), 0);
    // What a long turn looks like on a real hub: dozens of different tools in one folded group. The text is
    // put in and measured in one step, so a re-render in between cannot put the short text back.
    const row = await names.evaluate((el) => {
      el.textContent = Array.from({ length: 60 }, (_, i) => `mcp__server_${i}__some_tool ×${i + 1}`).join(' · ');
      const view = document.getElementById('view');
      const btn = el.closest('.tgroup-btn');
      const time = btn.querySelector('time').getBoundingClientRect();
      return { cut: el.scrollWidth > el.clientWidth, right: el.getBoundingClientRect().right, edge: btn.getBoundingClientRect().right, time: time.width > 0 && time.right <= btn.getBoundingClientRect().right, sideways: Math.max(view.scrollWidth - view.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth) };
    });
    assert.equal(row.sideways, 0);
    assert.ok(row.cut && row.right <= row.edge, 'the names end inside their row');
    assert.equal(row.time, true, 'the time of the group stays in view');

    await page.goto(`${base}/#/activity`);
    const chip = page.locator('.act-side .chiplist .schip-name').first();
    await chip.waitFor();
    const box = await chip.evaluate((el) => {
      el.textContent = 'A session with a very long name that does not fit beside its label in the side panel';
      const view = document.getElementById('view');
      return { right: el.closest('.schip').getBoundingClientRect().right, edge: el.closest('.panel, section').getBoundingClientRect().right, sideways: Math.max(view.scrollWidth - view.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth) };
    });
    assert.equal(box.sideways, 0);
    assert.ok(box.right <= box.edge, 'the chip ends inside its panel');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('all eight run tabs fit beside the list, drop their icons before they scroll, and stay at the top while the panel scrolls', { skip }, async () => {
  const { page, errors, close } = await open('#/runs/r1');
  try {
    await page.locator('#runtab-messages').click();
    await page.locator('.run-archive .archlist').waitFor();
    assert.deepEqual((await page.locator('.run-tabs [role=tab]').allInnerTexts()).map(flat), ['Flow', 'Messages 35', 'Task', 'Checks 1 1 failed check', 'History 12', 'Usage', 'Parameters 3', 'Roles 2']);
    for (const width of [1440, 1366, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const bar = await tabBar(page);
      assert.equal(bar.scrolls, 0, `the tab bar fits at ${width}px`);
      const last = await page.locator('#runtab-roles').boundingBox();
      assert.ok(last.x + last.width <= width, `Roles is whole at ${width}px`);
    }
    // With the list hidden the run is wide: the icons are back.
    await page.setViewportSize({ width: 1440, height: 900 });
    assert.equal((await tabBar(page)).icons, 0);
    await page.locator('#runs-list-toggle').click();
    await page.locator('#runs-list[hidden]').waitFor({ state: 'attached' });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.run-tabs .tab > .ic')).display !== 'none');
    assert.deepEqual(await tabBar(page).then((b) => [b.icons, b.scrolls]), [8, 0]);
    await page.locator('#runs-list-toggle').click();
    await page.locator('#runs-list:not([hidden])').waitFor();

    // The bar stays under the top bar while the messages scroll, and still switches tabs.
    const viewTop = await page.evaluate(() => Math.round(document.getElementById('view').getBoundingClientRect().top));
    assert.ok((await tabBar(page)).top > viewTop + 100, 'below the run header at first');
    await page.evaluate(() => { document.getElementById('view').scrollTop = 900; });
    await page.waitForFunction((top) => Math.abs(Math.round(document.querySelector('.run-tabs').getBoundingClientRect().top) - top) <= 1, viewTop);
    await page.locator('#runtab-task').click();
    await page.locator('.run-tabpanel[aria-labelledby=runtab-task]').waitFor();

    // A narrow window: the bar scrolls inside itself, the page does not, and the picked tab is in view.
    await page.setViewportSize({ width: 600, height: 900 });
    await page.locator('#runtab-roles').focus();
    await page.keyboard.press('Enter');
    await page.locator('.run-tabpanel[aria-labelledby=runtab-roles]').waitFor();
    assert.ok((await tabBar(page)).scrolls > 0);
    assert.equal(await sideways(page), 0);
    const roles = await page.locator('#runtab-roles').boundingBox();
    assert.ok(roles.x >= 0 && roles.x + roles.width <= 600, 'the picked tab is in view');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('the run list shows whole titles, keeps ids with the other facts, and reaches the bottom of the window', { skip }, async () => {
  const { page, errors, close } = await open('#/runs/r1');
  try {
    const item = (id) => page.locator(`.runlist > li[data-key="${id}"]`);
    await item('r1').waitFor();
    assert.equal(await item('r1').locator('.ritem-name').innerText(), 'Per-key token-bucket rate limiting');
    assert.equal(await item('r5').locator('.ritem-name').innerText(), 'Rate-limit the hook endpoint');
    for (const id of ['r1', 'r5', 'r2']) {
      assert.equal(await item(id).locator('.ritem-name').evaluate((el) => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1), true, `${id}: the title is not cut`);
      assert.equal(await item(id).locator('.ritem-sub .ritem-id').innerText(), id);
      assert.equal(await item(id).locator('.ritem-top .chip').isVisible(), true);
    }
    const list = await page.locator('#runs-list').evaluate((el) => ({ bottom: el.getBoundingClientRect().bottom, max: parseFloat(getComputedStyle(el).maxHeight) }));
    assert.ok(list.max >= 900 - 100, `the list may use the window's height (${list.max}px of 900)`);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a review has the width: the list steps aside while one is open, and comes back when asked', { skip }, async () => {
  const { page, errors, close } = await open('#/runs/r5');
  try {
    await page.locator('.review-workspace .rv').waitFor();
    const toggle = page.locator('#runs-list-toggle');
    await page.locator('#runs-list[hidden]').waitFor({ state: 'attached' });
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.match(await toggle.getAttribute('title'), /steps aside while a review is open/);
    const wide = (await page.locator('.review-workspace .rv').boundingBox()).width;
    assert.ok(wide >= 780, `the diff side is ${Math.round(wide)}px wide at 1440`);
    // Asked back: it stays for this run, and going to another run changes nothing.
    await toggle.click();
    await page.locator('#runs-list:not([hidden])').waitFor();
    assert.ok((await page.locator('.review-workspace .rv').boundingBox()).width < wide);
    await page.locator('.runlist > li[data-key="r1"] a.ritem').click();
    await page.waitForURL(/#\/runs\/r1$/);
    await page.locator('.run-detail .detail-id .mono', { hasText: /^r1$/ }).waitFor();
    assert.equal(await page.locator('#runs-list').isVisible(), true);
    await page.locator('.runlist > li[data-key="r5"] a.ritem').click();
    await page.waitForURL(/#\/runs\/r5$/);
    await page.locator('.review-workspace .rv').waitFor();
    assert.equal(await page.locator('#runs-list').isVisible(), true, 'still shown for this review');
    // Hidden again for the review only: a run without a review shows the list as before.
    await toggle.click();
    await page.locator('#runs-list[hidden]').waitFor({ state: 'attached' });
    await openRun(page, 'r1');
    await page.locator('#runs-list:not([hidden])').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('agenthub.runsListHidden')), 'false', 'the saved choice is the owner\'s own');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('the Flow tab draws the flow once, and a station names its role with the session under it', { skip }, async () => {
  const { page, errors, close } = await open('#/runs/r1');
  try {
    await page.locator('#runtab-flow').click();
    const panel = page.locator('.run-tabpanel');
    await panel.locator('svg.dg').waitFor();
    assert.equal(await panel.locator('svg.dg').count(), 1);
    assert.equal(await panel.locator('.strip').count(), 0, 'no second picture of the same flow');
    assert.deepEqual(await panel.locator('.dg-step .dg-role').allTextContents(), ['Implementer', 'Reviewer', 'Implementer', 'Implementer', 'Implementer']);
    const run = await (await fetch(`${base}/api/runs/r1`)).json();
    const sessions = (await (await fetch(`${base}/api/state`)).json()).sessions;
    const name = (role) => sessions.find((s) => s.id === run.bindings[role]).name;
    assert.equal(await panel.locator('.dg-step').nth(0).locator('.dg-foot').textContent(), name('implementer'));
    assert.equal(await panel.locator('.dg-step').nth(1).locator('.dg-foot').textContent(), name('reviewer'));
    assert.equal(await panel.locator('.dg-step.is-cur .dg-label').textContent(), 'Review');
    assert.equal(await panel.locator('.dg-step').nth(3).locator('.dg-foot').textContent(), 'end of the run');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('Messages: a reply is a card with its agent\'s edge, and what a role was sent has a header band', { skip }, async () => {
  const { page, errors, close } = await open('#/runs/r1', { colorScheme: 'light' });
  try {
    await page.locator('#runtab-messages').click();
    await page.locator('.run-archive .archlist').waitFor();
    const reply = page.locator('.archlist > .arch-item.arch-assistant').first();
    assert.equal(await reply.evaluate((el) => el.classList.contains('arch-reply')), true);
    assert.match(await reply.evaluate((el) => getComputedStyle(el).boxShadow), /rgb\(217, 119, 87\).*inset|inset.*rgb\(217, 119, 87\)/, 'a Claude reply has the Claude edge');
    const codex = page.locator('.archlist > .arch-item.arch-assistant.ag-codex').first();
    assert.match(await codex.evaluate((el) => getComputedStyle(el).boxShadow), /rgb\(16, 163, 127\)/, 'a Codex reply has the Codex edge');
    const sent = page.locator('.archlist > .arch-item.arch-hub').first();
    assert.equal(await sent.evaluate((el) => el.classList.contains('arch-in')), true);
    const band = await sent.locator('.arch-head').evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, line: getComputedStyle(el).borderBottomWidth, card: getComputedStyle(el.parentElement).backgroundColor }));
    assert.ok(band.bg !== band.card && band.bg !== 'rgba(0, 0, 0, 0)' && band.line === '1px', 'the header is a band');
    assert.match(flat(await sent.locator('.arch-head').innerText()), /^Hub message → Implementer Delivered/);
    // Still everything the archive said before: the summary, the original behind a toggle, the provenance.
    assert.equal(await sent.locator('.hubsum-text').count(), 1);
    await sent.getByRole('button', { name: 'Show original' }).click();
    await sent.getByRole('button', { name: 'Hide original' }).waitFor();
    assert.equal(await page.evaluate(() => { const v = document.getElementById('view'); return v.scrollWidth - v.clientWidth; }), 0);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});
