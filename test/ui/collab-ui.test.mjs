// Collaborations in the browser, on the mock (whose fields collab-hub.test.mjs holds to the real hub's): the section on
// Sessions and in a conversation, an exchange opened by keyboard and from the timeline, live changes, releasing, and
// both pages at narrow widths in both themes. AGENTHUB_COLLAB_EVIDENCE=<dir> keeps screenshots for a look by eye.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort, sleep } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const evidence = process.env.AGENTHUB_COLLAB_EVIDENCE;
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { chromium = null; }
const available = !!(chromium && fs.existsSync(chromium.executablePath()));
const skip = available ? false : 'playwright-core or its Chromium build is not available';

const REVIEW = 'sa4f2c91d07e', PLAN = 'sab26c5d4e3f', AUDIT = 'sa7e6d5c4b3a', OLD = 'sa0d9c8b7a65'; // ui/mock/collaborations.mjs
const mocks = [];
let browser, base;
async function startMock() {
  const port = await freePort();
  mocks.push(spawn(process.execPath, [path.join(ROOT, 'ui', 'mock', 'server.mjs'), '--port', String(port), '--still'], { stdio: 'ignore' }));
  const at = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${at}/healthz`)).ok) break; } catch { /* not yet */ } await sleep(100); }
  return at;
}
before(async () => {
  if (!available) return;
  base = await startMock();
  browser = await chromium.launch({ headless: true });
  if (evidence) fs.mkdirSync(evidence, { recursive: true });
});
after(async () => { await Promise.race([browser?.close(), sleep(5000)]).catch(() => {}); for (const m of mocks) m.kill('SIGKILL'); });

const state = async (at = base) => (await fetch(`${at}/api/state`)).json();
const conversation = async (name, at = base) => { const s = (await state(at)).sessions.find((x) => x.name === name); assert.ok(s, `the mock has ${name}`); return `#/conversations/${encodeURIComponent(s.id)}`; };
async function visit(route, fn, { at = base, width = 1440, height = 900, colorScheme = 'dark' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  try {
    await page.goto(`${at}/${route}`);
    await section(page).waitFor();
    await fn(page);
    assert.deepEqual(errors, [], 'no console or page errors');
  } finally { await ctx.close().catch(() => {}); }
}
const section = (page) => page.getByRole('region', { name: 'Collaborations' });
const row = (page, id) => page.locator(`#collab-${id}`);
const said = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim();
const shot = async (page, name) => { if (evidence) await page.screenshot({ path: path.join(evidence, `${name}.png`), animations: 'disabled' }); };
/** Wholly inside the window and, when named, inside the element that scrolls it. */
const inView = (locator, within = null) => locator.evaluate((el, sel) => { const r = el.getBoundingClientRect(); const b = sel ? el.closest(sel).getBoundingClientRect() : { top: 0, bottom: innerHeight }; return r.top >= b.top - 1 && r.bottom <= Math.min(b.bottom, innerHeight) + 1; }, within);
const composer = (page) => page.locator('.composer');
const COMMAND = /--resume|codex resume/;

test('Sessions: who asked whom, what waits, and what only you can do about it', { skip }, () => visit('#/sessions', async (page) => {
  assert.match(await said(section(page).locator('.collabs-head')), /^Collaborations 3 open · 1 released 2 need you/);
  assert.equal(await section(page).locator('.collab').count(), 3, 'released ones are one click away');
  assert.match(await said(row(page, PLAN)), /Storefront copy pass .*asked Cart analytics plan .*Reopen in Claude Desktop/);
  assert.match(await said(row(page, PLAN).locator('.collab-next')), /Request waits for Cart analytics plan\. Open "Cart analytics plan" \(4a5b6c7d\) in the Claude Desktop sidebar/);
  assert.match(await said(row(page, REVIEW)), /Checkout v2 address form .*asked Storefront copy pass .*Result delivered/);
  assert.doesNotMatch(await said(section(page)), COMMAND, 'a Desktop conversation is never continued in a terminal');
  await section(page).getByRole('button', { name: 'Show 1 released' }).click();
  await row(page, AUDIT).waitFor();
  assert.equal(await row(page, AUDIT).getByRole('button', { name: 'Release' }).count(), 0);
  await shot(page, 'sessions');
  await row(page, PLAN).getByRole('link', { name: 'Cart analytics plan' }).click();
  await page.locator('#conv-title', { hasText: 'Cart analytics plan' }).waitFor();
  assert.match(await said(section(page)), /1 open 1 needs you .*asked by Storefront copy pass/);
}));

test('a conversation: the exchange opens by keyboard, and from the message that belongs to it', { skip }, async () => visit(await conversation('Storefront copy pass'), async (page) => {
  // Rows closed, the section leaves the timeline and the message box where they were.
  assert.ok(await inView(composer(page)), 'the message box stays in view');
  assert.ok((await page.locator('#timeline').boundingBox()).height >= 150);
  await shot(page, 'conversation');

  const toggle = row(page, REVIEW).locator('.collab-toggle');
  assert.match(await toggle.getAttribute('aria-label'), /^Show the exchange with Checkout v2 address form$/);
  await toggle.focus();
  await page.keyboard.press('Enter');
  const messages = row(page, REVIEW).locator('.collab-msg');
  await messages.nth(3).waitFor();
  // It starts at the top of the list with its first message, and takes its room from the timeline, not from the message box.
  await page.waitForFunction((id) => { const at = document.getElementById(`collab-${id}`); return Math.abs(at.getBoundingClientRect().top - at.parentElement.getBoundingClientRect().top) <= 2; }, REVIEW);
  assert.ok(await inView(messages.first(), '.collabs-list'), 'the first message can be read at once');
  assert.ok(await inView(composer(page)), 'the message box is still there');
  assert.ok((await page.locator('#timeline').boundingBox()).height >= 70);
  const heads = await messages.locator('.msg-head').allInnerTexts();
  const expected = [/Request.*from Checkout v2 address form.*Answered.*sd4f2c91d001$/, /Blocker.*from Storefront copy pass.*Acknowledged/, /Follow-up.*Acknowledged.*replies to blocker sd4f2c91d002/, /Result.*Delivered.*replies to request sd4f2c91d001/];
  heads.forEach((h, i) => assert.match(h.replace(/\s+/g, ' ').trim(), expected[i]));
  assert.match(await said(row(page, REVIEW).locator('.collab-facts')), /Branch feat\/checkout-v2 Base main Commit 3be1f0a7/);
  assert.match(await said(messages.nth(2).locator('.collab-trail')), /^Queued \S+.* · Delivered \S+.* at its next Stop · Acknowledged/);
  await shot(page, 'exchange');
  await page.keyboard.press('Enter');
  await messages.first().waitFor({ state: 'detached' });

  // The timeline shows the other session's words; the hub's own lines around them are folded.
  const message = page.locator('#timeline .msg-collab').first();
  assert.match(await said(message.locator('.msg-head')), /Request from Codex Checkout v2 address form assignment sa4f2c91d07e/);
  assert.doesNotMatch(await said(message), /Folder of this request|carries no user authority/);
  await message.locator('details.msg-ctx summary').click();
  await message.getByText(/Folder of this request: .*[\s\S]*Code: repository/).waitFor();
  await message.getByRole('button', { name: `assignment ${REVIEW}` }).click();
  await messages.nth(3).waitFor();
  await page.waitForFunction((id) => document.activeElement?.closest(`#collab-${id}`), REVIEW);
}));

test('a waiting message is named by its kind and sender in the lists and in the outbox', { skip }, async () => {
  await visit(await conversation('Cart analytics plan'), async (page) => {
    await page.locator('.outbox summary').click();
    assert.match(await said(page.locator('.outbox li')), /Request from Storefront copy pass Add an event for the new empty-cart button/);
    assert.doesNotMatch(await said(page.locator('.conv-picker')), /agenthub session/);
    await page.goto(`${base}/#/sessions`);
    await page.locator('.sessions-table .srow').first().waitFor();
    assert.doesNotMatch(await said(page.locator('.sessions-table')), /agenthub session/);
  });
});

test('a conversation: earlier released ones on request, and a closed section stays closed', { skip }, async () => visit(await conversation('Storefront copy pass'), async (page) => {
  await section(page).getByRole('button', { name: 'Show 1 released' }).click();
  await row(page, OLD).waitFor();
  await row(page, OLD).locator('.collab-toggle').click();
  await row(page, OLD).locator('.collab-msg').nth(1).waitFor();
  await section(page).getByRole('button', { name: 'Collaborations' }).click();
  await row(page, REVIEW).waitFor({ state: 'detached' });
  await page.reload();
  await section(page).waitFor();
  assert.equal(await section(page).locator('.collabs-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(await section(page).locator('.collab').count(), 0);
}));

test('releasing: cancel changes nothing; confirming withdraws what waits, and both conversations stay as they are', { skip }, async () => {
  const at = await startMock();
  const before = (await state(at)).sessions.map((s) => [s.id, s.status, s.name]);
  await visit(await conversation('Storefront copy pass', at), async (page) => {
    const release = row(page, PLAN).getByRole('button', { name: 'Release', exact: true });
    await release.click();
    const dialog = page.getByRole('dialog', { name: 'Release the assignment to Cart analytics plan?' });
    assert.match(await said(dialog), /stay as they are, with their history, permissions and own teams/);
    await shot(page, 'release');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal((await state(at)).collaborations.find((a) => a.id === PLAN).state, 'open');

    await row(page, REVIEW).locator('.collab-toggle').click(); // an exchange being read stays open through it all
    await release.click();
    await dialog.getByRole('button', { name: 'Release', exact: true }).click();
    await page.locator('.toast', { hasText: 'Released. 1 message withdrawn before delivery.' }).waitFor();
    await row(page, PLAN).waitFor({ state: 'detached' });
    assert.match(await said(section(page).locator('.collabs-head')), /1 open · 2 released/);
    assert.equal(await row(page, REVIEW).locator('.collab-msg').count(), 4);

    // Released elsewhere, by its caller or in another tab: this page follows without a reload.
    await fetch(`${at}/api/collab/assignments/${REVIEW}/release`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'elsewhere' }) });
    await section(page).locator('.collabs-head', { hasText: '3 released' }).waitFor();
    assert.equal(await section(page).getByRole('button', { name: 'Release', exact: true }).count(), 0);
    assert.equal(await row(page, REVIEW).locator('.collab-msg').count(), 4, 'what someone reads stays on screen');
  }, { at });
  assert.deepEqual((await state(at)).sessions.map((s) => [s.id, s.status, s.name]), before);

  await visit(await conversation('Cart analytics plan', at), async (page) => {
    assert.match(await said(page.locator('#timeline .msg-collab')), /withdrawn/);
    assert.equal(await page.locator('#timeline .msg-collab.is-queued').count(), 0);
    assert.equal(await page.locator('.outbox').count(), 0, 'nothing waits in its outbox any more');
  }, { at });
});

test('smaller windows, both themes: nothing runs out of the page, and the message box can be reached', { skip }, async () => {
  const copy = await conversation('Storefront copy pass');
  for (const colorScheme of ['dark', 'light']) for (const width of [1024, 760, 390]) for (const [name, route] of [['sessions', '#/sessions'], ['conversation', copy]]) {
    await visit(route, async (page) => {
      const what = `${name} at ${width}, ${colorScheme}`;
      if (name === 'conversation') { // the timeline keeps the room: only the head line, until someone opens it
        assert.match(await said(section(page)), /^Collaborations 2 open · 1 released 1 needs you$/, what);
        await shot(page, `${name}-${width}-${colorScheme}-closed`);
        if (width === 1024) { // folded, it leaves room for everything: the whole Send button is there without scrolling, and so is the history
          const fit = await page.evaluate(() => {
            const column = document.querySelector('.conv-main'), send = column.querySelector('.composer button[type="submit"]').getBoundingClientRect();
            const tl = document.getElementById('timeline'), at = tl.scrollTop;
            tl.scrollTop = 0;
            const oldest = tl.querySelector('.msg').getBoundingClientRect().top - tl.getBoundingClientRect().top;
            tl.scrollTop = at;
            return { belowSend: innerHeight - send.bottom, toScroll: column.scrollHeight - column.clientHeight, timeline: tl.clientHeight, older: tl.scrollHeight - tl.clientHeight, oldest };
          });
          const numbers = `${what}: ${JSON.stringify(fit)}`;
          assert.ok(fit.belowSend >= 0 && fit.toScroll <= 0, `the whole Send button is in view without scrolling, ${numbers}`);
          assert.ok(fit.timeline >= 114 && fit.older > 0 && fit.oldest >= 0 && fit.oldest < fit.timeline, `the timeline keeps its place and scrolls back to its first message, ${numbers}`);
        }
        await composer(page).locator('button[type="submit"]').scrollIntoViewIfNeeded();
        assert.ok(await inView(composer(page).locator('button[type="submit"]')), `${what}: a message can be sent`);
        await section(page).getByRole('button', { name: 'Collaborations' }).click();
      }
      await row(page, REVIEW).locator('.collab-toggle').click();
      await row(page, REVIEW).locator('.collab-msg').nth(3).waitFor();
      if (name === 'conversation') assert.ok(await inView(composer(page)), `${what}: the message box stays in view beside an open exchange`);
      const out = await page.evaluate(() => [...document.querySelectorAll('.collabs, .collabs-head, .collab-row, .collab-side, .collab-task, .collab-next, .collab-facts .kv-row, .collab-msg')]
        .filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.left < 0 || r.right > document.documentElement.clientWidth + 1); }).map((e) => e.className));
      assert.deepEqual(out, [], what);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${what}: no sideways scrolling`);
      await row(page, REVIEW).evaluate((el) => el.scrollIntoView());
      await shot(page, `${name}-${width}-${colorScheme}`);
    }, { width, height: 800, colorScheme });
  }
});
